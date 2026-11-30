import { newsWebhook } from '$live/demos/news'
import { NEWS_LIMITS } from '$lib/server/news-stories'
import { newsStore, recordWebhook } from '$lib/server/news-metrics'
import { createNewsPost } from '$lib/server/news-webhook'

export const POST = createNewsPost({
	take: () => newsStore().take(),
	handle: input => newsWebhook.handle(input),
	limit: NEWS_LIMITS.bodyBytes,
	maxInFlight: NEWS_LIMITS.httpInFlight,
	observe: recordWebhook
})
