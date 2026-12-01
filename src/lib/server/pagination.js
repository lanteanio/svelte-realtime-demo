import { redis } from '$lib/server/redis'
import { metrics } from '$lib/server/metrics'
import { createPaginationLog } from './pagination-log.js'
import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus'
import { createCachedScrape } from './cached-scrape.js'

const dropped = metrics.counter('demo_pagination_dropped_entries_total', 'Visitor rows evicted at append time.')
const refusals = metrics.counter('demo_pagination_refused_appends_total', 'Appends refused while draining legacy overflow.')
const duration = metrics.histogram('demo_pagination_purge_seconds', 'Seconds spent purging visitor rows from the pagination log.')

let log
export function paginationLog() {
	log ??= createPaginationLog(redis.redis, 'demos:pagination')
	return log
}
export function recordDropped(count) {
	if (count) dropped.inc({}, count)
}
export function recordRefusal() { refusals.inc() }
export function recordPurge(seconds) { duration.observe({}, seconds) }

const shared = createMetrics()
const rows = shared.gauge('demo_pagination_retained_rows', 'Rows retained in the pagination log.')
const bytes = shared.gauge('demo_pagination_retained_bytes', 'Redis memory allocated to the pagination list, sampled by MEMORY USAGE.')
const backlog = shared.gauge('demo_pagination_purge_backlog', 'Visitor rows awaiting purge.')

export const paginationMetrics = createCachedScrape(async () => {
	if (redis.redis.status !== 'ready') return ''
	const snapshot = await paginationLog().stats()
	rows.set(snapshot.rows)
	bytes.set(snapshot.bytes)
	backlog.set(snapshot.backlog)
	return shared.serialize()
})
