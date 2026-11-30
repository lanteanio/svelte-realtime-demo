import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { PAGINATION_LOG_LIMITS, createPaginationLog } from '../../src/lib/server/pagination-log.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
// Two connections stand in for two replicas sharing one Redis.
const replicaA = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const replicaB = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const keys = []
after(async () => {
	if (keys.length) await replicaA.del(...keys)
	await Promise.all([replicaA.quit(), replicaB.quit()])
})

const entry = (id) => JSON.stringify({ id, message: 'm' })

async function seededLog() {
	const key = `pagination-test:${randomUUID()}`
	keys.push(key)
	await replicaA.rpush(key, ...Array.from({ length: PAGINATION_LOG_LIMITS.seeded }, (_, i) => entry(`seed-${i}`)))
	return { key, a: createPaginationLog(replicaA, key), b: createPaginationLog(replicaB, key) }
}

test('concurrent appends on two replicas keep the seed and only the newest appended entries', async () => {
	const { key, a, b } = await seededLog()
	const total = PAGINATION_LOG_LIMITS.appended + 300
	const evicted = (await Promise.all(Array.from({ length: total }, (_, i) => (i % 2 ? a : b).append(entry(`added-${i}`))))).flat()
	const list = await replicaA.lrange(key, 0, -1)
	assert.equal(list.length, PAGINATION_LOG_LIMITS.seeded + PAGINATION_LOG_LIMITS.appended)
	assert.deepEqual(list.slice(0, PAGINATION_LOG_LIMITS.seeded), Array.from({ length: PAGINATION_LOG_LIMITS.seeded }, (_, i) => entry(`seed-${i}`)))
	// Every appended entry is either still listed or was reported evicted, once.
	const kept = list.slice(PAGINATION_LOG_LIMITS.seeded)
	assert.equal(evicted.length, 300)
	assert.equal(new Set([...kept, ...evicted]).size, total)
	assert.equal(list.some((raw) => !raw.startsWith('{')), false, 'no eviction marker left behind')
})

test('trimming reports exactly the appended entries it removed, even with appends racing it', async () => {
	const { key, a, b } = await seededLog()
	for (let i = 0; i < 50; i++) await a.append(entry(`before-${i}`))
	const racing = Array.from({ length: 50 }, (_, i) => b.append(entry(`racing-${i}`)))
	const [removed] = await Promise.all([a.trimAppended(), ...racing])
	const list = await replicaA.lrange(key, 0, -1)
	const remaining = list.slice(PAGINATION_LOG_LIMITS.seeded)
	// What the trim removed and what is still listed partition every append.
	assert.equal(removed.length + remaining.length, 100)
	assert.equal(new Set([...removed, ...remaining]).size, 100)
	assert.equal(list.length, PAGINATION_LOG_LIMITS.seeded + remaining.length)
	assert.deepEqual(await a.trimAppended(), remaining)
	assert.equal(await replicaA.llen(key), PAGINATION_LOG_LIMITS.seeded)
})
