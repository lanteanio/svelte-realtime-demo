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
		topN: 16,
		topicPublishRatePerSec: false,
		subjects,
		breaker
	})
})

export const topkFirehose = interest.firehose('demos:topk')
export const newsFirehose = interest.firehose('demos:news')
export const jobsRefresh = interest.firehose('demos:jobs')
export const pressureFirehose = interest.firehose('demos:pressure', { graceMs: 15_000 })
export const clusterCronFirehose = interest.firehose('demos:cluster-cron', { graceMs: 15_000 })
// Keep counter-resume and from-seq ticking through offline simulation and
// Pause/Resume windows (up to 90s after the lone visitor disconnects/pauses).
export const counterResumeFirehose = interest.firehose('demos:counter-resume', { graceMs: 90_000 })
export const fromSeqFirehose = interest.firehose('demos:from-seq', { graceMs: 90_000 })
