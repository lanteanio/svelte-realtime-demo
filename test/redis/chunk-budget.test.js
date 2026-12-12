import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { redisTime } from '../helpers/redis-clock.js'
import { createChunkBudget } from '../../src/lib/server/chunk-budget.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
// Two connections stand in for two replicas sharing one Redis.
const replicaA = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const replicaB = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const prefix = `chunk-budget-test:${randomUUID()}:`
after(async () => {
	const keys = await replicaA.keys(`${prefix}*`)
	if (keys.length) await replicaA.del(...keys)
	await Promise.all([replicaA.quit(), replicaB.quit()])
})

const keyFor = (hour) => `${prefix}${hour}`
const limits = { perHour: 100 }
const budgetA = createChunkBudget(replicaA, keyFor, limits)
const budgetB = createChunkBudget(replicaB, keyFor, limits)

test('two replicas racing for the last units of the hour get exactly the budget between them', async () => {
	const now = Date.now()
	const key = keyFor(Math.floor(now / 3_600_000))
	// Measure the deadline when the counter is created. Redis wall time
	// can move backwards during the race, increasing a relative TTL.
	const start = await redisTime(replicaA)
	assert.equal(await budgetA.take(now), true)
	const end = await redisTime(replicaA)
	const expires = await replicaA.pexpiretime(key)
	const created = expires - 2 * 60 * 60 * 1000
	assert.ok(created >= Math.min(start, end) && created <= Math.max(start, end),
		`counter deadline ${expires} outside the two-hour window for ${start}..${end}`)
	for (let i = 1; i < 90; i++) assert.equal(await budgetA.take(now), true)
	const outcomes = await Promise.all(Array.from({ length: 200 }, (_, i) => (i % 2 ? budgetA : budgetB).take(now)))
	assert.equal(outcomes.filter(Boolean).length, 10)
	assert.equal(await replicaA.pexpiretime(key), expires, 'later requests must not extend the budget')
	assert.ok(await replicaA.pttl(key) > 0)
})

test('the next hour starts with a fresh budget', async () => {
	const nextHour = Date.now() + 3_600_000
	const outcomes = await Promise.all(Array.from({ length: 150 }, (_, i) => (i % 2 ? budgetA : budgetB).take(nextHour)))
	assert.equal(outcomes.filter(Boolean).length, 100)
})
