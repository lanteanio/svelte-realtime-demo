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

function stores() {
	const keys = { stories: `news-test:${randomUUID()}:stories`, receipts: `news-test:${randomUUID()}:received` }
	used.push(keys.stories, keys.receipts, keys.stories + ':ingress', keys.stories + ':last-cleanup', keys.stories + ':seeded')
	return { keys, a: createNewsStories(replicaA, keys), b: createNewsStories(replicaB, keys) }
}

const story = (id = randomUUID()) => ({ id, headline: 'h', summary: 's', source: 'webhook', publishedAt: Date.now() })

test('one signed story replayed concurrently on two replicas is appended once', async () => {
	const { keys, a, b } = stores()
	const replayed = story()
	const outcomes = await Promise.all(Array.from({ length: 50 }, (_, i) => (i % 2 ? a : b).append(replayed)))
	assert.equal(outcomes.filter(result => result.status === "appended").length, 1)
	assert.equal(await replicaA.llen(keys.stories), 1)
})

test('concurrent distinct appends never leave the list over its cap, and each dropped story is reported once', async () => {
	const { keys, a, b } = stores()
	const ids = Array.from({ length: 100 }, () => randomUUID())
	const results = await Promise.all(ids.map((id, i) => (i % 2 ? a : b).append(story(id))))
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
	assert.equal((await a.append(s, now)).status, 'appended')
	assert.equal((await a.append(s, now + NEWS_LIMITS.windowMs + NEWS_LIMITS.skewMs)).status, 'duplicate')
	const ttl = await replicaA.pttl(keys.receipts)
	assert.ok(ttl > NEWS_LIMITS.windowMs && ttl <= NEWS_LIMITS.windowMs + 2 * NEWS_LIMITS.skewMs, `receipt pttl ${ttl}`)
	assert.equal((await a.append(s, now + NEWS_LIMITS.windowMs + 2 * NEWS_LIMITS.skewMs + 1)).status, 'appended', 'pruned once past its lifetime')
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

test('two replicas share the independent fixed ingress budget, including its expiry', async () => {
	const { keys, a, b } = stores()
	const result = await Promise.all(Array.from({ length: NEWS_LIMITS.httpPerMinute + 3 }, (_, i) => (i % 2 ? a : b).take()))
	assert.equal(result.filter(Boolean).length, NEWS_LIMITS.httpPerMinute)
	const key = keys.stories + ':ingress'
	assert.ok(await replicaA.pttl(key) > 0)
	await replicaA.del(key)
	assert.equal(await b.take(), true)
})

test('snapshots, cleanup and concurrent appends respect row, byte and work bounds during migration', async () => {
	const { keys, a, b } = stores()
	const batch = NEWS_LIMITS.trimBatch
	const old = Array.from({ length: NEWS_LIMITS.stories + batch * 3 }, (_, i) => JSON.stringify(story('old-' + i)))
	await replicaA.rpush(keys.stories, ...old)
	assert.deepEqual(await a.snapshot(), old.slice(-NEWS_LIMITS.stories))
	const fresh = story()
	const first = await b.append(fresh)
	assert.equal(first.status, 'busy')
	assert.deepEqual(first.dropped, old.slice(0, batch))
	assert.equal(await replicaB.zscore(keys.receipts, fresh.id), null)
	assert.deepEqual(await a.trim(), old.slice(batch, batch * 2))
	const stats = await b.stats()
	assert.equal(stats.backlog, batch)
	assert.ok(stats.cleanupAge >= 0)
	await a.trim()
	assert.equal((await b.append(fresh)).status, 'appended')
	const oversized = story('oversized')
	oversized.summary = 'x'.repeat(NEWS_LIMITS.storyBytes)
	await assert.rejects(a.append(oversized))
	assert.equal(await replicaB.zscore(keys.receipts, oversized.id), null)
	await replicaA.rpush(keys.stories, JSON.stringify(oversized))
	const result = await a.append(story())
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
	await b.append(signed)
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
	assert.equal((await a.append(signed)).status, 'duplicate')
	assert.deepEqual((await b.purge()).revealed, [], 'an already visible seed is not republished')
})
