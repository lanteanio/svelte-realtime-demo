import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { readFieldPerformanceDay, recordFieldPerformanceSample } from '../../src/lib/server/field-performance.js'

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
