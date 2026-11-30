import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus'
import { metrics } from '$lib/server/metrics'
import { redis } from '$lib/server/redis'
import { createCachedScrape } from './cached-scrape.js'
import { createTraceLog, eraseTraceLog } from './forget-traces.js'

export const traceStore = createTraceLog(redis.redis)
const rejected = metrics.counter('demo_forget_trace_capacity_rejections_total', 'Trace bursts refused at a per-visitor or shared capacity limit.')
const duration = metrics.histogram('demo_forget_trace_erasure_seconds', 'Seconds spent erasing one visitor trace log.')
const gauges = createMetrics()
const readiness = createMetrics()
const complete = readiness.gauge('demo_forget_trace_cutover_complete', 'One after all old trace writers drain and the retained lists have been reconciled.')
const count = gauges.gauge('demo_forget_trace_logs', 'Retained visitor trace logs.')
const rows = gauges.gauge('demo_forget_trace_rows', 'Rows retained in visitor trace logs.')
const bytes = gauges.gauge('demo_forget_trace_bytes', 'Serialized JSON bytes retained in visitor trace logs.')
const age = gauges.gauge('demo_forget_trace_oldest_seconds', 'Age in seconds of the oldest retained visitor trace log.')

export function recordTraceRefusal() { rejected.inc() }

export function warmTraceStorage() {
	// A temporary Redis outage is retried by the next write or scrape.
	traceStore.prepare().catch(() => {})
}

export async function eraseVisitorTraces(client, userId) {
	const start = performance.now()
	try { return await eraseTraceLog(client, userId) }
	finally { duration.observe({}, (performance.now() - start) / 1000) }
}

export const traceMetrics = createCachedScrape(async () => {
	if (redis.redis.status !== 'ready') return ''
	const stats = await traceStore.stats()
	if (!stats) {
		warmTraceStorage()
		complete.set(0)
		return readiness.serialize()
	}
	complete.set(stats.complete ? 1 : 0)
	if (!stats.complete) return readiness.serialize()
	count.set(stats.users)
	rows.set(stats.rows)
	bytes.set(stats.bytes)
	age.set(stats.oldestSeconds)
	return readiness.serialize() + gauges.serialize()
})
