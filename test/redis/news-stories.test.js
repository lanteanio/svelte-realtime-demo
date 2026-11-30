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
	used.push(keys.stories, keys.receipts)
	return { keys, a: createNewsStories(replicaA, keys), b: createNewsStories(replicaB, keys) }
}

const story = (id = randomUUID()) => ({ id, headline: 'h', summary: 's', source: 'webhook', publishedAt: Date.now() })

test('one signed story replayed concurrently on two replicas is appended once', async () => {
	const { keys, a, b } = stores()
	const replayed = story()
	const outcomes = await Promise.all(Array.from({ length: 50 }, (_, i) => (i % 2 ? a : b).append(replayed)))
	assert.equal(outcomes.filter((dropped) => dropped !== null).length, 1)
	assert.equal(await replicaA.llen(keys.stories), 1)
})

test('concurrent distinct appends never leave the list over its cap, and each dropped story is reported once', async () => {
	const { keys, a, b } = stores()
	const ids = Array.from({ length: 100 }, () => randomUUID())
	const results = await Promise.all(ids.map((id, i) => (i % 2 ? a : b).append(story(id))))
	const dropped = results.flat().map((raw) => JSON.parse(raw).id)
	const listed = (await replicaA.lrange(keys.stories, 0, -1)).map((raw) => JSON.parse(raw).id)
	assert.equal(listed.length, NEWS_LIMITS.stories)
	assert.equal(dropped.length, ids.length - NEWS_LIMITS.stories)
	assert.equal(new Set([...listed, ...dropped]).size, ids.length, 'every story is either listed or reported dropped')
})

test('a receipt outlives the acceptance window and then expires', async () => {
	const { keys, a } = stores()
	const now = Date.now()
	const s = story()
	assert.notEqual(await a.append(s, now), null)
	assert.equal(await a.append(s, now + NEWS_LIMITS.windowMs + NEWS_LIMITS.skewMs), null)
	const ttl = await replicaA.pttl(keys.receipts)
	assert.ok(ttl > NEWS_LIMITS.windowMs && ttl <= NEWS_LIMITS.windowMs + 2 * NEWS_LIMITS.skewMs, `receipt pttl ${ttl}`)
	assert.notEqual(await a.append(s, now + NEWS_LIMITS.windowMs + 2 * NEWS_LIMITS.skewMs + 1), null, 'pruned once past its lifetime')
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
