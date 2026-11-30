/**
 * GET /metrics - Prometheus text exposition format.
 *
 * Scrape-time, no continuous accounting on the publish hot path. Gated by a
 * shared-secret token when `METRICS_SCRAPE_TOKEN` is set in the env: the
 * scraper must send `X-Scrape-Token: <secret>`. When the env var is unset
 * the endpoint is OPEN (existing deployments that scrape without auth keep
 * working unchanged); recommended that any deployment beyond a single
 * trusted host sets the token.
 */
import { error } from '@sveltejs/kit'
import { metrics } from '$lib/server/metrics'

import { sessionMetrics } from '$lib/server/session-metrics'
import { traceMetrics } from '$lib/server/forget-trace-metrics'
import { boardMetrics } from '$lib/server/board-capacity-metrics'
import { chatMetrics } from '$lib/server/chat-metrics'
import { newsMetrics } from '$lib/server/news-metrics'
import { paginationMetrics } from '$lib/server/pagination'
import { redis } from '$lib/server/redis'
import { createNotificationQueue } from '$lib/server/notification-queue'
import { createNotificationQueueMetrics } from '$lib/server/notification-queue-metrics'

const notificationQueueMetrics = createNotificationQueueMetrics(() => createNotificationQueue(redis.redis).stats())

export async function GET({ request }) {
	const expected = process.env.METRICS_SCRAPE_TOKEN
	if (expected) {
		const provided = request.headers.get('x-scrape-token')
		if (provided !== expected) error(401, 'Unauthorized')
	}
	const [notifications, pagination, news, traces, sessions, boards, chat] = await Promise.all([notificationQueueMetrics(), paginationMetrics(), newsMetrics(), traceMetrics(), sessionMetrics(), boardMetrics(), chatMetrics()])
	return new Response(metrics.serialize() + notifications + pagination + news + traces + sessions + boards + chat, {
		headers: {
			'content-type': 'text/plain; version=0.0.4; charset=utf-8',
			'cache-control': 'private, no-store'
		}
	})
}
