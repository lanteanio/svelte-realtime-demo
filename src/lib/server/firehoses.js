import { createPublishRateAggregator } from 'svelte-adapter-uws-extensions/redis/publish-rate'
import { redis, breaker } from '$lib/server/redis'
import { createFirehoseInterest } from '$lib/server/firehose-interest'

/**
 * Cluster-wide interest in the demo's periodic publishers (see
 * firehose-interest.js). One aggregator per worker on its own channel: a
 * participating worker broadcasts its observer counts once a second, and a
 * remote count is trusted for three seconds, two missed beats plus margin.
 */
const interest = createFirehoseInterest({
	breaker,
	createAggregator: (subjects) => createPublishRateAggregator(redis, {
		channel: 'demos:firehose-interest',
		publishInterval: 1_000,
		staleAfter: 3_000,
		topN: 8,
		topicPublishRatePerSec: false,
		subjects,
		breaker
	})
})

export const topkFirehose = interest.firehose('demos:topk')
export const newsFirehose = interest.firehose('demos:news')
export const jobsRefresh = interest.firehose('demos:jobs')
