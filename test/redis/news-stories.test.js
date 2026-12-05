import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { NEWS_LIMITS, createNewsStories } from '../../src/lib/server/news-stories.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
// Two connections stand in for two replicas sharing one Redis.
const replicaA = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const replicaB = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const used = []
after(async () => {
	if (used.length) await replicaA.del(...used)
	await Promise.all([replicaA.quit(), replicaB.quit()])
})

function stores(limits = NEWS_LIMITS) {
	const keys = { stories: `news-test:${randomUUID()}:stories`, receipts: `news-test:${randomUUID()}:received` }
	used.push(keys.stories, keys.receipts, keys.stories + ':ingress', keys.stories + ':ingress-publish', keys.stories + ':ingress-invalid', keys.stories + ':last-cleanup', keys.stories + ':seeded')
	return { keys, a: createNewsStories(replicaA, keys, limits), b: createNewsStories(replicaB, keys, limits) }
}

const story = (id = randomUUID()) => ({ id, headline: 'h', summary: 's', source: 'webhook', publishedAt: Date.now() })

test('one signed story replayed concurrently on two replicas is appended once', async () => {
	const { keys, a, b } = stores()
	const replayed = story()
	const outcomes = await Promise.all(Array.from({ length: 50 }, (_, i) => (i % 2 ? a : b).append(replayed, 'source-a')))
	assert.equal(outcomes.filter(result => result.status === "appended").length, 1)
	assert.equal(await replicaA.llen(keys.stories), 1)
})

test('concurrent distinct appends never leave the list over its cap, and each dropped story is reported once', async () => {
	const { keys, a, b } = stores()
	const ids = Array.from({ length: 100 }, () => randomUUID())
	const results = await Promise.all(ids.map((id, i) => (i % 2 ? a : b).append(story(id), 'source-' + (i % 11))))
	const dropped = results.flatMap(result => result.dropped).map((raw) => JSON.parse(raw).id)
	const listed = (await replicaA.lrange(keys.stories, 0, -1)).map((raw) => JSON.parse(raw).id)
	assert.equal(listed.length, NEWS_LIMITS.stories)
	assert.equal(dropped.length, ids.length - NEWS_LIMITS.stories)
	assert.equal(new Set([...listed, ...dropped]).size, ids.length, 'every story is either listed or reported dropped')
})

test('a receipt outlives the acceptance window and then expires', async () => {
	const { keys, a } = stores()
	const now = Date.now()
	const s = story()
	assert.equal((await a.append(s, 'source-a', now)).status, 'appended')
	assert.equal((await a.append(s, 'source-a', now + NEWS_LIMITS.windowMs + NEWS_LIMITS.skewMs)).status, 'duplicate')
	const ttl = await replicaA.pttl(keys.receipts)
	assert.ok(ttl > NEWS_LIMITS.windowMs && ttl <= NEWS_LIMITS.windowMs + 2 * NEWS_LIMITS.skewMs, `receipt pttl ${ttl}`)
	assert.equal((await a.append(s, 'source-a', now + NEWS_LIMITS.windowMs + 2 * NEWS_LIMITS.skewMs + 1)).status, 'appended', 'pruned once past its lifetime')
})

test('the trim pass reduces a list left over its cap and reports what it dropped', async () => {
	const { keys, a } = stores()
	await replicaA.rpush(keys.stories, ...Array.from({ length: 30 }, (_, i) => JSON.stringify({ id: `legacy-${i}` })))
	const dropped = await a.trim()
	assert.equal(dropped.length, 6)
	assert.equal(JSON.parse(dropped[0]).id, 'legacy-0')
	assert.equal(await replicaA.llen(keys.stories), NEWS_LIMITS.stories)
	assert.equal((await a.trim()).length, 0)
})

test('only new stories spend a source share or the shared Redis publish budget', async () => {
	const { keys, a, b } = stores({ ...NEWS_LIMITS, httpPerMinute: 3, publishPerSourcePerMinute: 2 })
	const accepted = story()
	const fleet = keys.stories + ':ingress'
	const sources = keys.stories + ':ingress-publish'
	const copies = await Promise.all([a.append(accepted, 'source-a'), b.append(accepted, 'source-a')])
	assert.deepEqual(copies.map(result => result.status).sort(), ['appended', 'duplicate'])
	assert.equal((await b.append(story(), 'source-a')).status, 'appended')
	assert.equal((await a.append(story(), 'source-a')).status, 'source-full')
	assert.equal((await b.append(story(), 'source-b')).status, 'appended')
	assert.equal((await b.append(accepted, 'source-b')).status, 'duplicate')
	assert.equal((await a.append(story(), 'source-c')).status, 'fleet-full')
	assert.equal(await replicaA.get(fleet), '3')
	assert.deepEqual(await replicaA.hgetall(sources), { 's:source-a': '2', 's:source-b': '1' })
	assert.equal(await replicaA.pexpiretime(sources), await replicaA.pexpiretime(fleet))
	assert.ok(await replicaA.pttl(fleet) > 0)
	await replicaA.del(fleet)
	assert.equal((await b.append(story(), 'source-a')).status, 'appended')
	assert.deepEqual(await replicaA.hgetall(sources), { 's:source-a': '1' })
})

test('a rolling worker charge counts toward the same publish fleet budget', async () => {
	const { keys, a } = stores({ ...NEWS_LIMITS, httpPerMinute: 2 })
	const fleet = keys.stories + ':ingress'
	await replicaA.set(fleet, '1', 'PX', 60_000)
	assert.equal((await a.append(story(), 'source-a')).status, 'appended')
	assert.equal((await a.append(story(), 'source-b')).status, 'fleet-full')
})

test('the default network share leaves room in the fleet budget for other publishers', async () => {
	const { a, b } = stores()
	assert.ok(NEWS_LIMITS.publishPerSourcePerMinute <= NEWS_LIMITS.httpPerMinute / 10)
	for (let i = 0; i < NEWS_LIMITS.publishPerSourcePerMinute; i++) {
		assert.equal((await (i % 2 ? a : b).append(story(), 'source-a')).status, 'appended')
	}
	assert.equal((await b.append(story(), 'source-a')).status, 'source-full')
	assert.equal((await b.append(story(), 'source-b')).status, 'appended')
})

test('snapshots, cleanup and concurrent appends respect row, byte and work bounds during migration', async () => {
	const { keys, a, b } = stores()
	const batch = NEWS_LIMITS.trimBatch
	const old = Array.from({ length: NEWS_LIMITS.stories + batch * 3 }, (_, i) => JSON.stringify(story('old-' + i)))
	await replicaA.rpush(keys.stories, ...old)
	assert.deepEqual(await a.snapshot(), old.slice(-NEWS_LIMITS.stories))
	const fresh = story()
	const first = await b.append(fresh, 'source-a')
	assert.equal(first.status, 'busy')
	assert.deepEqual(first.dropped, old.slice(0, batch))
	assert.equal(await replicaB.zscore(keys.receipts, fresh.id), null)
	assert.deepEqual(await a.trim(), old.slice(batch, batch * 2))
	const stats = await b.stats()
	assert.equal(stats.backlog, batch)
	assert.ok(stats.cleanupAge >= 0)
	await a.trim()
	assert.equal((await b.append(fresh, 'source-a')).status, 'appended')
	const oversized = story('oversized')
	oversized.summary = 'x'.repeat(NEWS_LIMITS.storyBytes)
	await assert.rejects(a.append(oversized, 'source-a'))
	assert.equal(await replicaB.zscore(keys.receipts, oversized.id), null)
	await replicaA.rpush(keys.stories, JSON.stringify(oversized))
	const result = await a.append(story(), 'source-a')
	assert.ok(result.dropped.map(raw => JSON.parse(raw).id).includes(oversized.id))
	const rows = await replicaB.lrange(keys.stories, 0, -1)
	assert.ok(rows.length <= NEWS_LIMITS.stories)
	assert.ok(rows.every(raw => Buffer.byteLength(raw) <= NEWS_LIMITS.storyBytes))
})

test('purge preserves the original seeds and receipts while clearing hidden and visible webhook stories', async () => {
	const { keys, a, b } = stores()
	const seed = { ...story('seed-a'), source: 'seed' }
	const guard = keys.stories + ':seeded'
	await a.seed(guard, [seed])
	const signed = story()
	await b.append(signed, 'source-a')
	const legacy = Array.from({ length: 60 }, (_, i) => JSON.stringify(story('old-' + i)))
	await replicaA.rpush(keys.stories, ...legacy)
	await b.seed(guard, [seed])
	assert.deepEqual(await a.snapshot(), legacy.slice(-NEWS_LIMITS.stories))
	const purge = await b.purge()
	assert.equal(purge.dropped, legacy.length + 1)
	assert.equal(purge.kept, 1)
	assert.deepEqual(purge.visible, legacy.slice(-NEWS_LIMITS.stories))
	assert.deepEqual(purge.revealed.map(raw => JSON.parse(raw)), [seed])
	assert.deepEqual((await a.snapshot()).map(raw => JSON.parse(raw).id), [seed.id])
	assert.equal((await a.append(signed, 'source-a')).status, 'duplicate')
	assert.deepEqual((await b.purge()).revealed, [], 'an already visible seed is not republished')
})

test('per-source invalid budget isolates sources, bounds tracked source cardinality, and leaves shared publish budget intact', async () => {
	const { keys, a, b } = stores({ ...NEWS_LIMITS, invalidPerSourcePerMinute: 4, invalidSourcesPerMinute: 3 })
	const resultsA = await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? a : b).takeInvalid('source-a')))
	assert.equal(resultsA.filter(Boolean).length, 4)

	// A second source (including the literal string 'window') gets its own invalid allowance.
	assert.equal(await b.takeInvalid('window'), true)
	assert.equal(await a.takeInvalid('source-c'), true)
	// Hash holds 'window' + 3 distinct prefixed sources; a 4th distinct source is refused without growing Redis.
	assert.equal(await b.takeInvalid('source-d'), false)
	assert.equal(await replicaA.hlen(keys.stories + ':ingress-invalid'), 4)
	assert.ok(await replicaA.ttl(keys.stories + ':ingress-invalid') > 0)
	assert.equal(await replicaA.exists(keys.stories + ':ingress', keys.stories + ':ingress-publish'), 0)

	// An immediate refusal on an empty window must not create an unexpiring hash key.
	const zero = stores({ ...NEWS_LIMITS, invalidPerSourcePerMinute: 0 })
	assert.equal(await zero.a.takeInvalid('source-x'), false)
	assert.equal(await replicaA.exists(zero.keys.stories + ':ingress-invalid'), 0)
})

test('purge restores evicted seed stories after visitor publishes fill the 24-story cap', async () => {
	const { keys, a, b } = stores()
	const seeds = Array.from({ length: 6 }, (_, i) => ({ ...story(`seed-${i}`), source: 'seed' }))
	const guard = keys.stories + ':seeded'
	await a.seed(guard, seeds)

	// 24 visitor stories evict all 6 seeds from the capped list.
	for (let i = 0; i < NEWS_LIMITS.stories; i++) {
		assert.equal((await (i % 2 ? a : b).append(story(`vis-${i}`), 'source-' + (i % 2))).status, 'appended')
	}
	const beforePurge = (await a.snapshot()).map(raw => JSON.parse(raw))
	assert.equal(beforePurge.filter(s => s.source === 'seed').length, 0)

	const restored = await b.purge(seeds)
	assert.equal(restored.dropped, NEWS_LIMITS.stories)
	assert.equal(restored.kept, 6)
	assert.equal(restored.revealed.length, 6)
	assert.deepEqual((await a.snapshot()).map(raw => JSON.parse(raw).id), seeds.map(s => s.id))
	// Already-visible seeds are not republished on a second purge.
	const secondPurge = await a.purge(seeds)
	assert.equal(secondPurge.dropped, 0)
	assert.equal(secondPurge.kept, 6)
	assert.deepEqual(secondPurge.revealed, [])

	// Partial eviction (20 visitor stories evict 2 of 6 seeds) restores only the missing 2 without duplicates.
	for (let i = 0; i < 20; i++) {
		assert.equal((await a.append(story(`partial-${i}`), 'later-source-' + (i % 2))).status, 'appended')
	}
	const partial = await b.purge(seeds)
	assert.equal(partial.dropped, 20)
	assert.equal(partial.kept, 6)
	assert.equal(partial.revealed.length, 2)
	assert.deepEqual((await a.snapshot()).map(raw => JSON.parse(raw).id).sort(), seeds.map(s => s.id).sort())
})
