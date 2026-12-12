import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { redisTime } from '../helpers/redis-clock.js'
import { readFieldPerformanceDay, recordFieldPerformanceSample, fieldPerformanceAdmission } from '../../src/lib/server/field-performance.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
// Two connections stand in for two replicas sharing one Redis.
const replicaA = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const replicaB = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
after(async () => {
	const keys = await replicaA.keys('field-performance:*')
	if (keys.length) await replicaA.del(...keys)
	await Promise.all([replicaA.quit(), replicaB.quit()])
})

// A segment hash holds two bookkeeping fields plus, per metric, two counters
// and one field per histogram bucket. Nothing a sender submits adds to that.
const MAX_SEGMENT_FIELDS = 120
const MAX_EXPORT_BYTES = 20_000

// Upcoming UTC days: keys expire a fixed time after the day they describe,
// so a fixed calendar date in the past would be dropped as it is written.
function upcomingDay(offset) {
	const date = new Date()
	date.setUTCDate(date.getUTCDate() + offset)
	return date.toISOString().slice(0, 10)
}

function sample(lcp, inp, cls, device = 'desktop') {
	return {
		schemaVersion: 1, device, connection: 'unknown',
		metrics: {
			lcp: { eligible: true, value: lcp },
			inp: { eligible: true, value: inp },
			cls: { eligible: true, value: cls }
		}
	}
}

async function segmentFields(day, device) {
	const keys = await replicaA.keys(`field-performance:*${day}:${device}:unknown:unknown`)
	let fields = 0
	for (const key of keys) fields += await replicaA.hlen(key)
	return fields
}

test('distinct submitted values neither grow stored fields nor the export', async () => {
	const day = upcomingDay(1)
	const start = Date.parse(`${day}T00:00:00Z`)
	// Spread over minutes so the per-minute budget is not what stops them.
	for (let i = 0; i < 5000; i++) {
		const now = new Date(start + Math.floor(i / 100) * 60_000)
		await recordFieldPerformanceSample(i % 2 ? replicaA : replicaB, sample(i * 719.3 + 0.1, i * 0.17 + 0.01, i / 50_000), now)
	}
	assert.ok(await segmentFields(day, 'desktop') <= MAX_SEGMENT_FIELDS)
	const exported = await readFieldPerformanceDay(replicaA, day)
	assert.equal(exported.segments.length, 1)
	assert.equal(exported.segments[0].navigationCount, 5000)
	assert.ok(JSON.stringify(exported).length <= MAX_EXPORT_BYTES)
})

test('concurrent senders on two replicas cannot exceed the shared minute budget', async () => {
	const day = upcomingDay(2)
	const now = new Date(`${day}T10:00:15Z`)
	const outcomes = await Promise.all(Array.from({ length: 400 }, (_, i) =>
		recordFieldPerformanceSample(i % 2 ? replicaA : replicaB, sample(1000, 100, 0.01, 'mobile'), now)))
	const exported = await readFieldPerformanceDay(replicaA, day)
	assert.equal(exported.segments[0].navigationCount, 120)
	assert.equal(outcomes.filter((admitted) => admitted === true).length, 120)
	// The next minute has its own allowance.
	assert.equal(await recordFieldPerformanceSample(replicaA, sample(1000, 100, 0.01, 'mobile'), new Date(`${day}T10:01:00Z`)), true)
})

test('the day budget holds across minutes and replicas', async () => {
	const day = upcomingDay(3)
	const start = Date.parse(`${day}T00:00:00Z`)
	const outcomes = []
	for (let batch = 0; batch < 170; batch++) {
		const now = new Date(start + batch * 60_000)
		outcomes.push(...await Promise.all(Array.from({ length: 120 }, (_, i) =>
			recordFieldPerformanceSample(i % 2 ? replicaA : replicaB, sample(500, 50, 0, 'tablet'), now))))
	}
	const exported = await readFieldPerformanceDay(replicaA, day)
	assert.equal(exported.segments[0].navigationCount, 20_000)
	assert.equal(outcomes.filter((admitted) => admitted === true).length, 20_000)
})

test('minute and UTC-day refusals report their actual reset and retain existing data and expiries', async () => {
	const day = upcomingDay(5)
	const start = Date.parse(day + 'T00:00:00Z')
	const now = new Date(start + 10 * 3600_000 + 15_250)
	const dayKey = 'field-performance:v2:budget:day:' + day
	const minuteIndex = Math.floor(now.getTime() / 60_000)
	const minuteKey = 'field-performance:v2:budget:minute:' + minuteIndex
	const segmentKey = 'field-performance:v2.1:' + day + ':desktop:unknown:unknown'
	const input = sample(2500, 200, 0.1)
	await replicaA.set(dayKey, '19998')
	await replicaA.set(minuteKey, '119')
	const before = await redisTime(replicaA)
	assert.deepEqual(await fieldPerformanceAdmission(replicaB, input, now), { admitted: true })
	const after = await redisTime(replicaA)
	assert.equal(Number(await replicaA.call('EXPIRETIME', segmentKey)), start / 1000 + 32 * 86400)
	assert.equal(Number(await replicaA.call('EXPIRETIME', dayKey)), start / 1000 + 2 * 86400)
	const minuteExpiry = await replicaA.pexpiretime(minuteKey)
	assert.ok(minuteExpiry >= Math.min(before, after) + 120000 && minuteExpiry <= Math.max(before, after) + 120000)
	const minute = await fieldPerformanceAdmission(replicaA, input, now)
	assert.deepEqual(minute, { admitted: false, budget: 'minute', retryAfter: 45 })
	await replicaA.set(dayKey, '20000', 'KEEPTTL')
	assert.deepEqual(await fieldPerformanceAdmission(replicaB, input, now),
		{ admitted: false, budget: 'day', retryAfter: 14 * 3600 - 15 })
	assert.equal(await replicaA.hget(segmentKey, 'navigationCount'), '1')
	assert.equal(await replicaA.pexpiretime(minuteKey), minuteExpiry)
	assert.equal(await replicaA.get(minuteKey), '120')
})

test('workers with clocks on different days consume the same Redis budget and report its remaining window', async t => {
	const [seconds] = await replicaA.time()
	const now = Number(seconds)
	const today = new Date(now * 1000).toISOString().slice(0, 10)
	// Seed today and tomorrow so a UTC midnight between operations is harmless.
	const tomorrow = new Date((now + 86_400) * 1000).toISOString().slice(0, 10)
	for (const day of [today, tomorrow]) await replicaA.set('field-performance:v2:budget:day:' + day, 19_999, 'EX', 120)
	const clock = t.mock.method(Date, 'now', () => (now - 3 * 86400) * 1000)
	const input = sample(1000, 200, 0.1)
	assert.deepEqual(await fieldPerformanceAdmission(replicaA, input), { admitted: true })
	clock.mock.mockImplementation(() => (now + 3 * 86400) * 1000)
	const reply = await fieldPerformanceAdmission(replicaB, input)
	const [after] = await replicaB.time()
	// An actual midnight opens a new shared day; use its remaining allowance.
	let refused = reply
	if (reply.admitted) {
		assert.notEqual(Math.floor(now / 86400), Math.floor(Number(after) / 86400))
		refused = await fieldPerformanceAdmission(replicaA, input)
	}
	assert.equal(refused.admitted, false)
	assert.equal(refused.budget, 'day')
	const latest = Number((await replicaA.time())[0])
	const end = (Math.floor(latest / 86400) + 1) * 86400
	assert.ok(refused.retryAfter >= end - latest && refused.retryAfter <= Math.min(86400, end - now))
	for (const offset of [-3, 3]) {
		const wrong = new Date((now + offset * 86400) * 1000).toISOString().slice(0, 10)
		assert.equal(await replicaA.exists('field-performance:v2.1:' + wrong + ':desktop:unknown:unknown'), 0)
	}
})
