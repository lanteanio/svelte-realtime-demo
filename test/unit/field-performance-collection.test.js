import assert from 'node:assert/strict'
import test from 'node:test'
import {
	FIELD_PERFORMANCE_FIELDS,
	RECORD_SAMPLE,
	fieldPerformanceEnabled,
	fieldPerformanceIncrements,
	parseFieldPerformanceSample,
	readFieldPerformanceBody,
	readFieldPerformanceDay,
	recordFieldPerformanceSample
} from '../../src/lib/server/field-performance.js'
import { summarizeFieldPerformance } from '../../scripts/field-performance.mjs'

function sample() {
	return {
		schemaVersion: 1,
		device: 'mobile', connection: '4g',
		metrics: {
			lcp: { eligible: true, value: 1200 },
			inp: { eligible: false, value: null },
			cls: { eligible: true, value: 0.04 }
		}
	}
}

function redisWithEval(reply = [1, 0]) {
	const calls = []
	return { calls, async eval(...args) { calls.push(args); return reply } }
}

function redisWithRows(rowsByKey) {
	const requested = []
	return {
		requested,
		pipeline() {
			const queued = []
			return {
				hmget(key, ...fields) {
					requested.push(key)
					queued.push(rowsByKey[key]
						? fields.map((field) => rowsByKey[key][field] ?? null)
						: fields.map(() => null))
					return this
				},
				async exec() { return queued.map((row) => [null, row]) }
			}
		}
	}
}

test('the 16 KiB UTF-8 limit includes the final byte and cancels an oversized undeclared stream', async () => {
	const encoded = new TextEncoder().encode(JSON.stringify(sample()))
	const body = new Uint8Array(16_384).fill(32)
	body.set(encoded)
	function request(extra, cancel) {
		let sent = false
		return { headers: new Headers(), body: new ReadableStream({
			pull(controller) {
				if (!sent) { sent = true; controller.enqueue(body); return }
				if (extra) controller.enqueue(new Uint8Array([32]))
				else controller.close()
			},
			cancel
		}) }
	}
	assert.deepEqual(await readFieldPerformanceBody(request(false, () => assert.fail('exact-sized request canceled'))), sample())
	let canceled = false
	const oversized = request(true, () => { canceled = true })
	await assert.rejects(readFieldPerformanceBody(oversized), { code: 'FIELD_PERFORMANCE_TOO_LARGE' })
	assert.equal(canceled, true)
	assert.equal(oversized.body.locked, false)
})

test('each exact Core Web Vitals rating boundary stays in its inclusive histogram bucket', async () => {
	const day = '2026-10-28'
	const key = 'field-performance:v2.1:' + day + ':mobile:4g:unknown'
	for (const values of [[2500, 200, 0.1], [4000, 500, 0.25]]) {
		const navigation = sample()
		for (const [index, metric] of ['lcp', 'inp', 'cls'].entries()) navigation.metrics[metric] = { eligible: true, value: values[index] }
		const fields = fieldPerformanceIncrements(parseFieldPerformanceSample(navigation))
		const hash = { collectorVersion: '2.1.0' }
		for (const field of fields) hash[field] = '20'
		const output = await readFieldPerformanceDay(redisWithRows({ [key]: hash }), day)
		const summary = summarizeFieldPerformance(output)
		const segment = summary.segments.find(row => row.device === 'mobile' && row.connection === '4g')
		for (const [index, metric] of ['lcp', 'inp', 'cls'].entries()) {
			assert.deepEqual(output.segments[0].metrics[metric].distribution, [{ value: values[index], count: 20 }])
			assert.equal(segment.metrics[metric].p75, values[index])
		}
	}
})

test('a navigation is admitted and counted by one script over fixed bucket fields', async () => {
	const redis = redisWithEval()
	assert.equal(await recordFieldPerformanceSample(redis, sample(), new Date('2026-10-28T12:00:30Z')), true)
	const [[script, keyCount, ...args]] = redis.calls
	assert.equal(script, RECORD_SAMPLE)
	assert.equal(keyCount, 3)
	const dayStart = Date.parse('2026-10-28T00:00:00Z') / 1000
	assert.deepEqual(args, [
		'field-performance:v2.1:2026-10-28:mobile:4g:unknown',
		'field-performance:v2:budget:day:2026-10-28',
		`field-performance:v2:budget:minute:${Math.floor(Date.parse('2026-10-28T12:00:30Z') / 60_000)}`,
		'2.1.0', dayStart + 32 * 86_400, dayStart + 2 * 86_400, 20_000, 120,
		Math.floor(Date.parse('2026-10-28T12:00:30Z') / 60000), Date.parse('2026-10-28T12:00:30Z') / 1000,
		// 1200 ms falls in the bucket bounded by 1250 ms, CLS 0.04 in the one bounded by 0.05.
		'navigationCount', 'lcp.eligibleCount', 'lcp.bucket:16', 'cls.eligibleCount', 'cls.bucket:3'
	])
	assert.equal(JSON.stringify(redis.calls).includes('identity'), false)
})

test('a spent budget reports the sample as not counted', async () => {
	assert.equal(await recordFieldPerformanceSample(redisWithEval([0, 30]), sample()), false)
})

test('every accepted value maps onto the fixed field set', () => {
	const fields = new Set()
	for (let i = 0; i < 5000; i++) {
		const value = sample()
		value.metrics.lcp.value = Math.random() * 3_600_000
		value.metrics.inp = { eligible: true, value: i === 0 ? 3_600_000 : Math.random() * 1000 }
		value.metrics.cls.value = i === 0 ? 100 : Math.random() * 2
		for (const field of fieldPerformanceIncrements(parseFieldPerformanceSample(value))) fields.add(field)
	}
	for (const field of fields) assert.ok(FIELD_PERFORMANCE_FIELDS.includes(field), field)
	assert.ok(fields.has('lcp.bucket:35') && fields.has('cls.bucket:21'), 'the largest accepted values land in the last bucket')
})

test('samples reject private additions, invalid dimensions, out-of-range values and inconsistent eligibility', () => {
	for (const mutate of [
		value => { value.identity = 'visitor-id' },
		value => { value.device = 'phone' },
		value => { value.metrics.lcp.value = -1 },
		value => { value.metrics.lcp.value = 3_600_001 },
		value => { value.metrics.cls.value = 100.5 },
		value => { value.metrics.inp.value = 20 },
		value => { delete value.metrics.cls }
	]) {
		const value = sample()
		mutate(value)
		assert.throws(() => parseFieldPerformanceSample(value), { code: 'FIELD_PERFORMANCE_INVALID' })
	}
})

test('the body reader stops at the cap whatever length is declared', async () => {
	const chunk = new Uint8Array(4096).fill(0x20)
	let pulled = 0
	// Node needs duplex for a streamed request body; the DOM typings lack it.
	const streamed = {
		method: 'POST',
		duplex: 'half',
		body: new ReadableStream({ pull(controller) { pulled++; controller.enqueue(chunk) } })
	}
	const endless = new Request('http://localhost/', streamed)
	await assert.rejects(readFieldPerformanceBody(endless), { code: 'FIELD_PERFORMANCE_TOO_LARGE' })
	assert.ok(pulled < 64, `read ${pulled} chunks of an endless body`)

	const declared = new Request('http://localhost/', { method: 'POST', body: '{}', headers: { 'content-length': '16385' } })
	await assert.rejects(readFieldPerformanceBody(declared), { code: 'FIELD_PERFORMANCE_TOO_LARGE' })

	const malformed = new Request('http://localhost/', { method: 'POST', body: new Uint8Array([0x7b, 0xff, 0x7d]) })
	await assert.rejects(readFieldPerformanceBody(malformed), { code: 'FIELD_PERFORMANCE_INVALID' })

	const valid = new Request('http://localhost/', { method: 'POST', body: JSON.stringify(sample()) })
	assert.deepEqual(await readFieldPerformanceBody(valid), sample())
})

test('daily exports read the fixed keys and report bucket bounds with missing coverage', async () => {
	const key = 'field-performance:v2.1:2026-10-28:mobile:4g:unknown'
	const row = { collectorVersion: '2.1.0', navigationCount: '2' }
	for (const name of ['lcp', 'inp', 'cls']) {
		row[`${name}.eligibleCount`] = '2'
		row[`${name}.missingCount`] = '1'
	}
	row['lcp.bucket:16'] = '1'
	row['inp.bucket:6'] = '1'
	row['cls.bucket:3'] = '1'
	const redis = redisWithRows({ [key]: row })
	const output = await readFieldPerformanceDay(redis, '2026-10-28')
	assert.equal(output.collectorVersion, '2.1.0')
	assert.equal(redis.requested.length, 20)
	assert.equal(output.segments.length, 1)
	assert.deepEqual(output.window, { start: '2026-10-28', end: '2026-10-29' })
	assert.deepEqual(output.coverage.geography, ['unknown'])
	assert.deepEqual(output.segments[0].metrics.lcp.distribution, [{ value: 1250, count: 1 }])
	assert.deepEqual(output.segments[0].metrics.inp.distribution, [{ value: 100, count: 1 }])
	assert.deepEqual(output.segments[0].metrics.cls.distribution, [{ value: 0.05, count: 1 }])
	const summary = summarizeFieldPerformance(output)
	const mobile = summary.segments.find(segment => segment.device === 'mobile' && segment.connection === '4g' && segment.geography === 'unknown')
	assert.equal(mobile.navigationCount, 2)
	assert.equal(mobile.metrics.lcp.sampleCount, 1)
	assert.equal(mobile.metrics.lcp.reason, 'insufficient-samples')
	assert.equal(summary.segments.filter(segment => segment.navigationCount === null).length, 19)
})

test('daily reads reject invalid dates and corrupt or inconsistent stored counters', async () => {
	const key = 'field-performance:v2.1:2026-10-28:desktop:unknown:unknown'
	await assert.rejects(readFieldPerformanceDay(redisWithRows({}), '2026-02-30'), { code: 'FIELD_PERFORMANCE_INVALID' })
	for (const row of [
		{ collectorVersion: '2.1.0', navigationCount: 'not-a-count' },
		{ collectorVersion: '1.0.0', navigationCount: '1' },
		{ collectorVersion: '2.1.0', navigationCount: '1', 'lcp.eligibleCount': '1' },
		{ collectorVersion: '2.1.0', navigationCount: '1', 'lcp.eligibleCount': '2', 'lcp.bucket:3': '2' }
	]) {
		await assert.rejects(readFieldPerformanceDay(redisWithRows({ [key]: row }), '2026-10-28'), /invalid stored sample/)
	}
})

test('the collection flag is read from the runtime environment on every call', (t) => {
	const previous = process.env.FIELD_PERFORMANCE_COLLECTION
	t.after(() => {
		if (previous === undefined) delete process.env.FIELD_PERFORMANCE_COLLECTION
		else process.env.FIELD_PERFORMANCE_COLLECTION = previous
	})
	delete process.env.FIELD_PERFORMANCE_COLLECTION
	assert.equal(fieldPerformanceEnabled(), false)
	process.env.FIELD_PERFORMANCE_COLLECTION = '1'
	assert.equal(fieldPerformanceEnabled(), true)
	process.env.FIELD_PERFORMANCE_COLLECTION = 'true'
	assert.equal(fieldPerformanceEnabled(), false)
})
