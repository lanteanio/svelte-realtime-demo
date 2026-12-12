import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { signNewsBody, verifyNewsRequest } from '../../src/lib/server/news-signature.js'
import { DEFAULT_SPEED, NEWS_SPEED_KEY, updateNewsSpeed, resetNewsControls, resetTopkControls } from '../../src/lib/server/firehose-controls.js'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { combineCounts } from 'svelte-realtime/server'
import { DEMO_TENANTS } from '../../src/lib/server/tenants.js'
import { NEWS_LIMITS, NEWS_PUBLISH_SOURCE, NewsPublishLimitError } from '../../src/lib/server/news-stories.js'

// Evaluate the real module with its imports replaced. The story script runs
// against real Redis in test/redis/news-stories.test.js; here it records
// what the webhook asks of it.
async function newsModule({ appended = [], trimmed = [], failTenant = null, purged = { dropped: 1, kept: 1, visible: [JSON.stringify({ id: "old" })], revealed: [] } } = {}) {
	const calls = { appended: [], published: [], tenantPublished: [], direct: [], trimmed: 0, incrby: [], purgeSeeds: [] }
	// Whether anyone in the cluster watches the trending lists, as the
	// firehose gate is told. Watched unless a test says otherwise.
	const firehose = { watched: true }
	const store = {
		seed: async () => {},
		snapshot: async () => [JSON.stringify({ id: 'story-a' }), JSON.stringify({ id: 'story-b' })],
		purge: async (seeds) => { calls.purgeSeeds.push(seeds); return purged },
		append: async (story, source) => { calls.appended.push({ id: story.id, source }); return { status: appended === null ? 'duplicate' : 'appended', dropped: appended ?? [] } },
		trim: async () => { calls.trimmed++; return trimmed }
	}
	const live = Object.assign((handler) => handler, {
		stream: (_topic, loader) => loader,
		cron: (_schedule, _topic, handler) => handler,
		derived: (_topics, fn) => fn,
		webhook: (_topic, config) => config,
		effect: (_topics, fn) => fn,
		aggregate: (_topic, reducers, options) => ({ reducers, options }),
		tenant: (id) => ({
			publish: (...args) => {
				if (id === failTenant) throw new Error(`${id} unavailable`)
				calls.tenantPublished.push([id, ...args])
			}
		})
	})
	// Direct list writes only exist so that a webhook bypassing the store
	// still runs and fails on its outcome rather than here.
	const redis = { redis: {
		set: async () => null,
		rpush: async () => { calls.direct.push('rpush'); return 1 },
		get: async () => null,
		lrange: async () => [JSON.stringify({ id: 'story-a' }), JSON.stringify({ id: 'story-b' })],
		incrby: async (_key, n) => { calls.incrby.push(n); return n }
	} }
	const deps = {
		signNewsBody, verifyNewsRequest, live,
		DEFAULT_SPEED, NEWS_SPEED_KEY, updateNewsSpeed,
		LiveError: class extends Error {},
		combineCounts,
		publish: (...args) => calls.published.push(args),
		TOPICS: { demoNewsStories: 'stories', demoNewsView: 'views', demoNewsControl: 'control', demoNewsTopkBase: 'topk' },
		redis, readControl: async () => ({ value: null, revision: 0 }),
		DEMO_TENANTS,
		NEWS_LIMITS, NEWS_PUBLISH_SOURCE, NewsPublishLimitError, newsStore: () => store, recordCleanup() {}, recordGroups() {},
		newsFirehose: { hooks: { onSubscribe() {}, onUnsubscribe() {} }, observed: () => firehose.watched }
	}
	let source = readFileSync(new URL('../../src/live/demos/news.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter((node) => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = `newsTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	let module
	try {
		module = await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${source}`).toString('base64'))
	} finally { delete globalThis[key] }
	return { module, calls, firehose }
}

function signed(payload) {
	const body = JSON.stringify(payload)
	return { body, headers: { 'x-news-signature': createHmac('sha256', 'demo-news-secret').update(body).digest('hex') } }
}

test('scheduled newsroom and Top-K resets publish each default with its new revision', async () => {
	const calls = []
	const client = { eval: async (_script, _n, key, _revision, _editor, value, changedBy) => {
		calls.push([key, value, changedBy])
		return String(calls.length)
	} }
	const published = []
	const ctx = {
		publish: (topic, event, data) => published.push([topic, event, data]),
		tenant: () => ({ publish() {} })
	}
	await resetNewsControls(client, ctx)
	await resetTopkControls(client, ctx)
	assert.deepEqual(calls, [
		['demos:news:speed', '5', ''],
		['demos:topk:speed', '5', ''],
		['demos:topk:bias', 'uniform', '']
	])
	assert.deepEqual(published, [
		['demos:news:control', 'set', { speed: 5, revision: '1', changedBy: '' }],
		['demos:topk:control:speed', 'set', { speed: 5, revision: '2', changedBy: '' }],
		['demos:topk:control:bias', 'set', { bias: 'uniform', revision: '3', changedBy: '' }]
	])
})

const story = (overrides = {}) => ({
	id: crypto.randomUUID(), headline: 'Launch window holds', summary: 'Telemetry nominal.', publishedAt: new Date().toISOString(), ...overrides
})

test('a signed body is accepted only within the window after signing and with a story id', async () => {
	const { module } = await newsModule()
	const fresh = story()
	assert.equal(module.newsWebhook.verify(signed(fresh)).id, fresh.id)
	const late = story({ publishedAt: new Date(Date.now() - NEWS_LIMITS.windowMs - 1000).toISOString() })
	assert.throws(() => module.newsWebhook.verify(signed(late)), /expired/)
	const ahead = story({ publishedAt: new Date(Date.now() + NEWS_LIMITS.skewMs + 60_000).toISOString() })
	assert.throws(() => module.newsWebhook.verify(signed(ahead)), /expired/)
	assert.throws(() => module.newsWebhook.verify(signed(story({ id: 'not-a-uuid' }))), /story id required/)
	assert.throws(() => module.newsWebhook.verify({ ...signed(fresh), body: JSON.stringify({ ...fresh, headline: 'edited' }) }), /invalid signature/)
})

test('a story id the store has already received is ignored and nothing is published', async () => {
	const { module, calls } = await newsModule({ appended: null })
	assert.equal(await module.newsWebhook.transform(story()), null)
	assert.equal(calls.appended.length, 1)
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published, [])
})

test('an accepted story announces each story the cap dropped, then is published as created', async () => {
	const dropped = [JSON.stringify({ id: 'old-1' }), JSON.stringify({ id: 'old-2' })]
	const { module, calls } = await newsModule({ appended: dropped })
	const fresh = story()
	const input = signed(fresh)
	Object.defineProperty(input.headers, NEWS_PUBLISH_SOURCE, { value: 'server-digest' })
	const mapped = await module.newsWebhook.transform(module.newsWebhook.verify(input))
	assert.deepEqual(mapped.event, 'created')
	assert.equal(mapped.data.id, fresh.id)
	assert.deepEqual(calls.appended, [{ id: fresh.id, source: 'server-digest' }])
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published, [['stories', 'deleted', { id: 'old-1' }], ['stories', 'deleted', { id: 'old-2' }], ['views', 'retired', { ids: ['old-1', 'old-2'] }]])
	assert.deepEqual(calls.tenantPublished, [
		['acme', 'stories', 'deleted', { id: 'old-1' }],
		['globex', 'stories', 'deleted', { id: 'old-1' }],
		['acme', 'stories', 'deleted', { id: 'old-2' }],
		['globex', 'stories', 'deleted', { id: 'old-2' }],
		['acme', 'stories', 'created', mapped.data],
		['globex', 'stories', 'created', mapped.data]
	])
})

test('the trending counts keep a bounded set of ids however many distinct stories are viewed', async () => {
	const { module } = await newsModule()
	const { reduce, combine } = module.trending.reducers.counts
	let acc = {}
	for (let i = 0; i < 2000; i++) {
		acc = reduce(acc, 'viewed', { storyId: `story-${i}` })
		if (i % 10 === 0) for (let j = 0; j < 3; j++) acc = reduce(acc, 'viewed', { storyId: 'headline' })
	}
	assert.ok(Object.keys(acc).length <= 64, `tracked ${Object.keys(acc).length} ids`)
	const top = Object.entries(acc).sort((a, b) => b[1] - a[1])[0][0]
	assert.equal(top, 'headline', 'the most viewed story stays on top')
	const buckets = Array.from({ length: 5 }, (_, b) => Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`b${b}-s${i}`, i + 1])))
	assert.ok(Object.keys(combine(...buckets)).length <= 64)
})

test('one ordered tick retains the same bounded counts as individual views through eviction', async () => {
	const { module } = await newsModule()
	const { reduce } = module.trending.reducers.counts
	const initial = Object.fromEntries(Array.from({ length: 64 }, (_, i) => ['story-' + i, 1]))
	const ids = ['story-68', 'story-0', 'story-68', 'story-1', 'story-1']
	const expected = ids.reduce((state, storyId) => reduce(state, 'viewed', { storyId }), initial)
	assert.deepEqual(reduce(initial, 'views', { ids }), expected)
	assert.equal(initial['story-0'], 1)
	assert.equal(Object.hasOwn(initial, 'story-68'), false)
})

test('an unwatched tick still trims the story list but views nothing; a watched tick views speed stories', async () => {
	const { module, calls, firehose } = await newsModule({ trimmed: [JSON.stringify({ id: 'over-cap' })] })
	const published = []
	const tenantPublished = []
	const ctx = {
		publish: (...args) => published.push(args),
		tenant: (id) => ({ publish: (...args) => tenantPublished.push([id, ...args]) })
	}

	firehose.watched = false
	await module.firehoseTick(ctx)
	assert.equal(calls.trimmed, 1, 'the trim runs while nobody watches')
	assert.deepEqual(published, [['stories', 'deleted', { id: 'over-cap' }], ['views', 'retired', { ids: ['over-cap'] }], ['views', 'retained', { ids: ['story-a', 'story-b'] }]])
	assert.deepEqual(tenantPublished, [
		['acme', 'stories', 'deleted', { id: 'over-cap' }],
		['globex', 'stories', 'deleted', { id: 'over-cap' }]
	])
	assert.deepEqual(calls.incrby, [])

	firehose.watched = true
	await module.firehoseTick(ctx)
	assert.equal(calls.trimmed, 2)
	const ticks = published.filter(([topic, event]) => topic === 'views' && event === 'views')
	assert.equal(ticks.length, 1)
	const payload = ticks[0][2]
	assert.ok(typeof payload === 'object' && 'ids' in payload)
	assert.equal(payload.ids.length, 5)
	assert.ok(payload.ids.every(id => ['story-a', 'story-b'].includes(id)))
	assert.deepEqual(calls.incrby, [5])
})

test('purge drops a viewed id from lifetime counts and a later periodic membership snapshot repairs a late view', async () => {
	const { module } = await newsModule()
	const { reduce } = module.trending.reducers.counts
	let state = { old: 4, kept: 2 }
	const published = []
	const purged = await module.purge({ publish: (...args) => published.push(args), tenant: () => ({ publish() {} }) })
	assert.deepEqual(purged, { dropped: 1, kept: 1 })
	for (const [topic, event, data] of published) if (topic === 'views') state = reduce(state, event, data)
	assert.deepEqual(state, { kept: 2 })
	state = reduce(state, 'viewed', { storyId: 'old' })
	assert.deepEqual(reduce(state, 'retained', { ids: ['kept'] }), { kept: 2 })
})

test('purge updates established subscribers when formerly hidden seed rows become visible', async () => {
	const old = [{ id: 'old-a' }, { id: 'old-b' }]
	const seed = { id: 'seed-a', source: 'seed', headline: 'Original' }
	const { module } = await newsModule({ purged: {
		dropped: 2, kept: 1, visible: old.map(row => JSON.stringify(row)), revealed: [JSON.stringify(seed)]
	} })
	const subscriber = new Map(old.map(row => [row.id, row]))
	const acmeSubscriber = new Map(old.map(row => [row.id, row]))
	const apply = (map) => (topic, event, data) => {
		if (topic !== 'stories') return
		if (event === 'deleted') map.delete(data.id)
		if (event === 'created') map.set(data.id, data)
	}
	await module.purge({
		publish: apply(subscriber),
		tenant: (id) => ({ publish: id === 'acme' ? apply(acmeSubscriber) : () => {} })
	})
	assert.deepEqual([...subscriber.values()], [seed])
	assert.deepEqual([...acmeSubscriber.values()], [seed])
})

test('one publication failure still allows later deletions, restored seeds and aggregate retirement', async () => {
	const { module } = await newsModule({ purged: {
		dropped: 2, kept: 1, visible: ['{"id":"a"}', '{"id":"b"}'], revealed: ['{"id":"seed","source":"seed"}']
	} })
	const sent = []
	await module.purge({
		publish(topic, event, data) {
			if (data.id === 'a') throw Error('subscriber unavailable')
			sent.push([topic, event, data])
		},
		tenant: () => ({ publish() {} })
	})
	assert.deepEqual(sent, [['stories', 'deleted', { id: 'b' }], ['stories', 'created', { id: 'seed', source: 'seed' }],
		['views', 'retired', { ids: ['a', 'b'] }]])
})

test('a tenant publish failure in webhook or purge still delivers to other scopes', async (t) => {
	t.mock.method(console, 'error', () => {})
	const { module, calls } = await newsModule({ appended: [JSON.stringify({ id: 'old-1' })], failTenant: 'acme' })
	const delivered = []
	await module.purge({
		publish: (...args) => delivered.push([null, ...args]),
		tenant: (id) => ({
			publish: (...args) => {
				if (id === 'acme') throw new Error('acme unavailable')
				delivered.push([id, ...args])
			}
		})
	})
	assert.deepEqual(delivered, [
		[null, 'stories', 'deleted', { id: 'old' }],
		['globex', 'stories', 'deleted', { id: 'old' }],
		[null, 'views', 'retired', { ids: ['old'] }]
	])
	const fresh = story()
	const input = signed(fresh)
	Object.defineProperty(input.headers, NEWS_PUBLISH_SOURCE, { value: 'server-digest' })
	const mapped = await module.newsWebhook.transform(module.newsWebhook.verify(input))
	assert.equal(mapped.event, 'created')
	assert.equal(mapped.data.id, fresh.id)
	assert.deepEqual(calls.tenantPublished, [
		['globex', 'stories', 'deleted', { id: 'old-1' }],
		['globex', 'stories', 'created', mapped.data]
	])
})

test('purge supplies the six canonical seed stories so evicted seeds are restored', async () => {
	const { module, calls } = await newsModule()
	await module.purge({ publish() {}, tenant: () => ({ publish() {} }) })
	assert.equal(calls.purgeSeeds.length, 1)
	assert.equal(calls.purgeSeeds[0].length, 6)
	assert.ok(calls.purgeSeeds[0].every((s) => s.source === 'seed' && s.id.startsWith('seed-') && typeof s.publishedAt === 'number'))
})
