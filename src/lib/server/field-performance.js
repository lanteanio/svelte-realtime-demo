import { readBoundedText } from './bounded-request-text.js'

// Anonymous field-performance aggregates in Redis.
//
// Samples are unauthenticated and stay untrusted: anyone can post one, and
// nothing here attests that a value was measured by a real browser. What
// the collector does guarantee is that a sender cannot grow what it stores
// or what an export reads. Values land in fixed, server-owned histogram
// buckets, so every segment hash has the same finite set of fields however
// many distinct values arrive, and a shared per-minute and per-day budget
// caps how many samples all replicas together accept.

const dimensions = {
	device: ['desktop', 'mobile', 'tablet', 'unknown'],
	connection: ['slow-2g', '2g', '3g', '4g', 'unknown'],
	geography: ['unknown']
}
const metricNames = ['lcp', 'inp', 'cls']

// Inclusive upper bounds: a value lands in the first bucket whose bound it
// does not exceed. The good and poor thresholds (LCP 2500/4000 ms, INP
// 200/500 ms, CLS 0.1/0.25) are themselves bounds, so a p75 read from bucket
// bounds rates a segment the same as the exact p75 would.
const TIMING_BOUNDS = [
	0, 8, 16, 25, 50, 75, 100, 150, 200, 250, 300, 400, 500, 600, 750, 1000,
	1250, 1500, 1750, 2000, 2500, 3000, 3500, 4000, 5000, 7500, 10_000, 15_000,
	20_000, 30_000, 60_000, 120_000, 300_000, 600_000, 1_800_000, 3_600_000
]
const BOUNDS = {
	lcp: TIMING_BOUNDS,
	inp: TIMING_BOUNDS,
	cls: [0, 0.01, 0.025, 0.05, 0.075, 0.1, 0.125, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10, 25, 100]
}

const RETENTION_SECONDS = 32 * 24 * 60 * 60
const COLLECTOR_VERSION = '2.1.0'
export const FIELD_PERFORMANCE_BODY_BYTES = 16_384
export const FIELD_PERFORMANCE_MINUTE_SAMPLES = 120
export const FIELD_PERFORMANCE_DAY_SAMPLES = 20_000

/** Every field a segment hash can hold. Reads ask for exactly these. */
export const FIELD_PERFORMANCE_FIELDS = Object.freeze(['collectorVersion', 'navigationCount', ...metricNames.flatMap((name) => [
	`${name}.eligibleCount`,
	`${name}.missingCount`,
	...BOUNDS[name].map((_, index) => `${name}.bucket:${index}`)
])])

// Admission and the counters it pays for commit together, so replicas
// racing on the last slot of a budget cannot both take it.
// KEYS: segment hash, day budget, minute budget.
// ARGV: collector version, segment expiry (unix s), day budget expiry
// (unix s), day limit, minute limit, proposed minute, optional fixture clock,
// fields to increment. Check the key window against Redis time before access.
export const RECORD_SAMPLE = `
local now = tonumber(ARGV[7]) or tonumber(redis.call('TIME')[1])
local minuteWindow = math.floor(now / 60)
if minuteWindow ~= tonumber(ARGV[6]) then return {2, now} end
local day = tonumber(redis.call('GET', KEYS[2]) or '0')
local minute = tonumber(redis.call('GET', KEYS[3]) or '0')
if day == nil or minute == nil then return redis.error_reply('invalid budget counter') end
if day >= tonumber(ARGV[4]) then return {-1, tonumber(ARGV[3]) - 86400 - now} end
if minute >= tonumber(ARGV[5]) then return {0, (minuteWindow + 1) * 60 - now} end
redis.call('INCR', KEYS[2])
redis.call('EXPIREAT', KEYS[2], ARGV[3])
redis.call('INCR', KEYS[3])
redis.call('EXPIRE', KEYS[3], 120)
redis.call('HSET', KEYS[1], 'collectorVersion', ARGV[1])
for i = 8, #ARGV do redis.call('HINCRBY', KEYS[1], ARGV[i], 1) end
redis.call('EXPIREAT', KEYS[1], ARGV[2])
return {1, 0}
`

function invalid(message = 'invalid sample') {
	return Object.assign(new Error(message), { code: 'FIELD_PERFORMANCE_INVALID' })
}

function validDay(value) {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
	const date = new Date(`${value}T00:00:00.000Z`)
	return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function keyFor(day, device, connection) {
	return `field-performance:v2.1:${day}:${device}:${connection}:unknown`
}

export function fieldPerformanceEnabled() {
	return process.env.FIELD_PERFORMANCE_COLLECTION === '1'
}

/**
 * Read a request body of at most FIELD_PERFORMANCE_BODY_BYTES and parse it
 * as JSON. Stops reading at the cap, whatever the declared length, so a
 * chunked body cannot make the server buffer more than one sample's worth.
 */
export async function readFieldPerformanceBody(request) {
	try {
		return JSON.parse(await readBoundedText(request, FIELD_PERFORMANCE_BODY_BYTES))
	} catch (cause) {
		if (cause instanceof RangeError) throw Object.assign(new Error('sample too large'), { code: 'FIELD_PERFORMANCE_TOO_LARGE' })
		if (cause instanceof SyntaxError) throw invalid()
		throw cause
	}
}

export function parseFieldPerformanceSample(input) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid()
	const keys = ['schemaVersion', 'device', 'connection', 'metrics']
	if (Object.keys(input).length !== keys.length || !keys.every(key => Object.hasOwn(input, key))) throw invalid()
	if (input.schemaVersion !== 1 || !dimensions.device.includes(input.device) || !dimensions.connection.includes(input.connection)) throw invalid()
	if (!input.metrics || typeof input.metrics !== 'object' || Array.isArray(input.metrics)) throw invalid()
	if (Object.keys(input.metrics).length !== metricNames.length || !metricNames.every(key => Object.hasOwn(input.metrics, key))) throw invalid()
	const metrics = {}
	for (const name of metricNames) {
		const metric = input.metrics[name]
		if (!metric || typeof metric !== 'object' || Array.isArray(metric)) throw invalid()
		if (Object.keys(metric).length !== 2 || typeof metric.eligible !== 'boolean' || !Object.hasOwn(metric, 'value')) throw invalid()
		if (metric.value !== null && (typeof metric.value !== 'number' || !Number.isFinite(metric.value) || metric.value < 0 || metric.value > BOUNDS[name].at(-1))) throw invalid()
		if (!metric.eligible && metric.value !== null) throw invalid()
		metrics[name] = { eligible: metric.eligible, value: metric.value }
	}
	return { device: input.device, connection: input.connection, metrics }
}

/** The fixed hash fields one sample increments. */
export function fieldPerformanceIncrements(sample) {
	const fields = ['navigationCount']
	for (const name of metricNames) {
		const metric = sample.metrics[name]
		if (!metric.eligible) continue
		fields.push(`${name}.eligibleCount`)
		fields.push(metric.value === null
			? `${name}.missingCount`
			: `${name}.bucket:${BOUNDS[name].findIndex((bound) => metric.value <= bound)}`)
	}
	return fields
}

/**
 * Record one navigation in the shared Redis clock's UTC window. The caller
 * proposes keys to avoid a second round trip on the normal path. A skewed
 * proposal is read-only and returns Redis time for a single corrected call.
 * An explicit date provides a repeatable clock for isolated store fixtures.
 */
export async function fieldPerformanceAdmission(redis, input, fixtureDate = undefined) {
	const sample = parseFieldPerformanceSample(input)
	const fields = fieldPerformanceIncrements(sample)
	const fixtureSecond = fixtureDate ? Math.floor(fixtureDate.getTime() / 1000) : ''
	let second = fixtureSecond === '' ? Math.floor(Date.now() / 1000) : fixtureSecond
	for (let attempt = 0; attempt < 2; attempt++) {
		const day = new Date(second * 1000).toISOString().slice(0, 10)
		const dayStart = Math.floor(second / 86_400) * 86_400
		const minute = Math.floor(second / 60)
		const [result, value] = await redis.eval(RECORD_SAMPLE, 3,
			keyFor(day, sample.device, sample.connection),
			`field-performance:v2:budget:day:${day}`,
			`field-performance:v2:budget:minute:${minute}`,
			COLLECTOR_VERSION, dayStart + RETENTION_SECONDS, dayStart + 2 * 86_400,
			FIELD_PERFORMANCE_DAY_SAMPLES, FIELD_PERFORMANCE_MINUTE_SAMPLES, minute, fixtureSecond, ...fields)
		if (result === 1) return { admitted: true }
		if (result === 0 || result === -1) return { admitted: false, budget: result === -1 ? 'day' : 'minute', retryAfter: value }
		if (result !== 2) throw new Error('Invalid field performance admission result')
		second = value
	}
	throw new Error('Field performance window changed during admission')
}

/** Preserve the boolean result for callers that only need to know whether a navigation was counted. */
export async function recordFieldPerformanceSample(redis, input, now = undefined) {
	return (await fieldPerformanceAdmission(redis, input, now)).admitted
}

function storedCount(raw) {
	if (raw === null || raw === undefined) return 0
	if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw)) throw new Error('invalid stored sample')
	const value = Number(raw)
	if (value > FIELD_PERFORMANCE_DAY_SAMPLES) throw new Error('invalid stored sample')
	return value
}

/**
 * The aggregate export for one UTC day. Reads a fixed set of keys and
 * fields, so its work and size do not depend on what was submitted.
 */
export async function readFieldPerformanceDay(redis, day) {
	if (!validDay(day)) throw invalid('invalid day')
	const segmentsToRead = dimensions.device.flatMap((device) => dimensions.connection.map((connection) => ({ device, connection })))
	const pipeline = redis.pipeline()
	for (const { device, connection } of segmentsToRead) pipeline.hmget(keyFor(day, device, connection), ...FIELD_PERFORMANCE_FIELDS)
	const replies = await pipeline.exec()
	const segments = []
	for (const [index, { device, connection }] of segmentsToRead.entries()) {
		const [cause, row] = replies[index]
		if (cause) throw cause
		const values = Object.fromEntries(FIELD_PERFORMANCE_FIELDS.map((field, position) => [field, row[position]]))
		if (values.navigationCount === null) continue
		if (values.collectorVersion !== COLLECTOR_VERSION) throw new Error('invalid stored sample')
		const navigationCount = storedCount(values.navigationCount)
		const metrics = {}
		for (const name of metricNames) {
			const eligibleCount = storedCount(values[`${name}.eligibleCount`])
			const missingCount = storedCount(values[`${name}.missingCount`])
			const distribution = []
			for (const [bucket, bound] of BOUNDS[name].entries()) {
				const count = storedCount(values[`${name}.bucket:${bucket}`])
				if (count > 0) distribution.push({ value: bound, count })
			}
			const counted = distribution.reduce((total, entry) => total + entry.count, missingCount)
			if (eligibleCount > navigationCount || counted !== eligibleCount) throw new Error('invalid stored sample')
			metrics[name] = { eligibleCount, missingCount, distribution }
		}
		segments.push({ device, connection, geography: 'unknown', navigationCount, metrics })
	}
	return {
		schemaVersion: 1,
		// Collection is supported only on isolated test deployments.
		datasetKind: 'test',
		collectorVersion: COLLECTOR_VERSION,
		window: { start: day, end: new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10) },
		coverage: dimensions,
		segments
	}
}
