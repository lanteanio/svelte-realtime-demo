import assert from 'node:assert/strict'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { combineCounts } from 'svelte-realtime/server'
import { NEWS_LIMITS, createNewsStories, signedRecently } from '../../src/lib/server/news-stories.js'

// Evaluate the real module with its imports replaced. The story script runs
// against real Redis in test/redis/news-stories.test.js; here it records
// what the webhook asks of it.
async function newsModule({ appended = [], trimmed = [] } = {}) {
	const calls = { appended: [], published: [], direct: [], trimmed: 0, incrby: [] }
	// Whether anyone in the cluster watches the trending lists, as the
	// firehose gate is told. Watched unless a test says otherwise.
	const firehose = { watched: true }
	const store = {
		append: async (story) => { calls.appended.push(story.id); return appended },
		trim: async () => { calls.trimmed++; return trimmed }
	}
	const live = Object.assign((handler) => handler, {
		stream: (_topic, loader) => loader,
		cron: (_schedule, _topic, handler) => handler,
		derived: (_topics, fn) => fn,
		webhook: (_topic, config) => config,
		aggregate: (_topic, reducers, options) => ({ reducers, options })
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
		createHmac, timingSafeEqual, live,
		LiveError: class extends Error {},
		combineCounts,
		publish: (...args) => calls.published.push(args),
		TOPICS: { demoNewsStories: 'stories', demoNewsView: 'views', demoNewsControl: 'control', demoNewsTopkBase: 'topk' },
		redis, readControl: async () => ({ value: null, revision: 0 }), writeControl: async () => 1,
		NEWS_LIMITS, createNewsStories: () => store, signedRecently,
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
	const mapped = await module.newsWebhook.transform(fresh)
	assert.deepEqual(mapped.event, 'created')
	assert.equal(mapped.data.id, fresh.id)
	assert.deepEqual(calls.appended, [fresh.id])
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published.map(([topic, event, data]) => [topic, event, data.id]), [['stories', 'deleted', 'old-1'], ['stories', 'deleted', 'old-2']])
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

test('an unwatched tick still trims the story list but views nothing; a watched tick views speed stories', async () => {
	const { module, calls, firehose } = await newsModule({ trimmed: [JSON.stringify({ id: 'over-cap' })] })
	const published = []
	const ctx = { publish: (...args) => published.push(args) }
	const views = () => published.filter(([topic]) => topic === 'views').length

	firehose.watched = false
	await module.firehoseTick(ctx)
	assert.equal(calls.trimmed, 1, 'the trim runs while nobody watches')
	assert.deepEqual(published, [['stories', 'deleted', { id: 'over-cap' }]])
	assert.deepEqual(calls.incrby, [])

	firehose.watched = true
	await module.firehoseTick(ctx)
	assert.equal(calls.trimmed, 2)
	assert.equal(views(), 5, 'the default speed of five views per tick')
	assert.deepEqual(calls.incrby, [5])
})
