import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { eraseTraceLog, traceLogKey } from '../../src/lib/server/forget-traces.js'
import { forgetRoundContributor, ROUND_TTL_SECONDS, roundOf, roundSetKey } from '../../src/lib/server/privacy-round.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
const client = createRedisClient({ url: process.env.REDIS_TEST_URL })
const redis = client.redis
const keys = new Set()
after(async () => {
	if (keys.size) await redis.del(...keys)
	await redis.quit()
})

test('the trace log erasure deletes one identity\'s log and reports its rows', async () => {
	const visitor = randomUUID()
	const other = randomUUID()
	for (const id of [visitor, other]) {
		keys.add(traceLogKey(id))
		await redis.rpush(traceLogKey(id), 'a', 'b', 'c')
	}
	assert.equal(await eraseTraceLog(redis, visitor), 3)
	assert.equal(await redis.exists(traceLogKey(visitor)), 0)
	assert.equal(await redis.llen(traceLogKey(other)), 3, 'another identity keeps its log')
	assert.equal(await eraseTraceLog(redis, visitor), 0, 'a repeat finds nothing')
})

test('the round erasure takes the visitor out of every round set that can still exist', async () => {
	const now = Date.now()
	const minute = roundOf(now)
	const visitor = randomUUID()
	const other = randomUUID()
	// The current round, the oldest one a set can outlive by its TTL, and the
	// one just ahead for a replica whose clock runs early.
	const oldest = minute - Math.ceil(ROUND_TTL_SECONDS / 60)
	const rounds = [minute + 1, minute, oldest]
	for (const round of rounds) {
		keys.add(roundSetKey(round))
		await redis.sadd(roundSetKey(round), visitor, other)
	}
	keys.add(roundSetKey(oldest - 1))
	await redis.sadd(roundSetKey(oldest - 1), visitor)

	assert.equal(await forgetRoundContributor(redis, visitor, now), rounds.length)
	for (const round of rounds) {
		assert.equal(await redis.sismember(roundSetKey(round), visitor), 0)
		assert.equal(await redis.sismember(roundSetKey(round), other), 1, 'other contributors stay')
	}
	// A set older than the TTL allows would have expired; the erasure does not reach for it.
	assert.equal(await redis.sismember(roundSetKey(oldest - 1), visitor), 1)
	assert.equal(await forgetRoundContributor(redis, visitor, now), 0, 'a repeat finds nothing')
})
