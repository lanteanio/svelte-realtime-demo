/**
 * GET /metrics - Prometheus text exposition format.
 *
 * Scrape-time, no continuous accounting on the publish hot path.
 * Gated by constant-time `X-Scrape-Token` verification via `isAuthorizedScrape`
 * (fail-closed in production unless `METRICS_ALLOW_UNAUTHENTICATED=1`).
 */
import { error } from '@sveltejs/kit'
import { isAuthorizedScrape } from '$lib/server/scrape-auth'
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
	if (!isAuthorizedScrape(request)) error(401, 'Unauthorized')
	const [notifications, pagination, news, traces, sessions, boards, chat] = await Promise.all([notificationQueueMetrics(), paginationMetrics(), newsMetrics(), traceMetrics(), sessionMetrics(), boardMetrics(), chatMetrics()])
	return new Response(metrics.serialize() + notifications + pagination + news + traces + sessions + boards + chat, {
		headers: {
			'content-type': 'text/plain; version=0.0.4; charset=utf-8',
			'cache-control': 'private, no-store'
		}
	})
}
