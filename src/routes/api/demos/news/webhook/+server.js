import { newsWebhook } from '$live/demos/news'
import { verifyNewsRequest } from '$lib/server/news-signature'
import { NEWS_LIMITS } from '$lib/server/news-stories'
import { newsStore, recordWebhook } from '$lib/server/news-metrics'
import { createNewsPost } from '$lib/server/news-webhook'
import { redis } from '$lib/server/redis'
import { sourceDigest } from '$lib/server/rpc-budget-key'

export const POST = createNewsPost({
	verify: verifyNewsRequest,
	takeInvalid: source => newsStore().takeInvalid(source),
	sourceKey: address => sourceDigest(redis.redis, redis.key('identity-source-secret'), address),
	handle: input => newsWebhook.handle(input),
	limit: NEWS_LIMITS.bodyBytes,
	bodyDeadlineMs: NEWS_LIMITS.bodyDeadlineMs,
	maxInFlight: NEWS_LIMITS.httpInFlight,
	maxInFlightPerSource: NEWS_LIMITS.httpInFlightPerSource,
	observe: recordWebhook
})
