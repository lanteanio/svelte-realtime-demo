import { newsWebhook, verifyNewsRequest } from '$live/demos/news'
import { NEWS_LIMITS } from '$lib/server/news-stories'
import { newsStore, recordWebhook } from '$lib/server/news-metrics'
import { createNewsPost } from '$lib/server/news-webhook'
import { redis } from '$lib/server/redis'
import { sourceDigest } from '$lib/server/rpc-budget-key'

export const POST = createNewsPost({
	verify: verifyNewsRequest,
	takeInvalid: source => newsStore().takeInvalid(source),
	sourceKey: ({ getClientAddress }) => {
		let address = ''
		try { address = getClientAddress() } catch { /* fall back to shared unknown source */ }
		return sourceDigest(redis.redis, redis.key('identity-source-secret'), address)
	},
	handle: input => newsWebhook.handle(input),
	limit: NEWS_LIMITS.bodyBytes,
	bodyDeadlineMs: NEWS_LIMITS.bodyDeadlineMs,
	maxInFlight: NEWS_LIMITS.httpInFlight,
	observe: recordWebhook
})
