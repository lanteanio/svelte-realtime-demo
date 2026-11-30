import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus'
import { metrics } from '$lib/server/metrics'
import { redis } from '$lib/server/redis'
import { createNewsStories } from './news-stories.js'
import { createCachedScrape } from './cached-scrape.js'

let store
export function newsStore() {
	store ??= createNewsStories(redis.redis, { stories: 'demos:news:stories', receipts: 'demos:news:received' })
	return store
}

const requests = metrics.counter('demo_news_webhook_requests_total', 'News webhook responses by HTTP status.', ['status'])
const duration = metrics.histogram('demo_news_cleanup_seconds', 'Seconds spent trimming and publishing evicted news stories.')
const groups = metrics.gauge('demo_news_lifetime_groups', 'Distinct story ids in the latest lifetime aggregate on this replica.')
groups.set(0)

export function recordWebhook(status) { requests.inc({ status: String(status) }) }
export function recordCleanup(seconds) { duration.observe({}, seconds) }
export function recordGroups(count) { groups.set(count) }

const shared = createMetrics()
const rows = shared.gauge('demo_news_story_rows', 'Physical rows in the shared news story list.')
const backlog = shared.gauge('demo_news_cleanup_backlog', 'Rows remaining above the news story cap.')
const age = shared.gauge('demo_news_cleanup_age_seconds', 'Seconds since the last completed Redis trim, or -1 before the first trim.')

export const newsMetrics = createCachedScrape(async () => {
	if (redis.redis.status !== 'ready') return ''
	const stats = await newsStore().stats()
	rows.set(stats.rows)
	backlog.set(stats.backlog)
	age.set(stats.cleanupAge)
	return shared.serialize()
})
