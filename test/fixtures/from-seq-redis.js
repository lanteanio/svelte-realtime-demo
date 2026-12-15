import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createPublishRateAggregator as createAggregator } from 'svelte-adapter-uws-extensions/redis/publish-rate'
import { createDemoReplay } from '../../src/lib/server/demo-replay.js'
import { createRealtimeBreaker } from '../../src/lib/server/redis-breakers.js'

const url = process.env.REDIS_TEST_URL
if (!url) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
// Prefix the raw durable store commands as well as the replay keys.
const prefix = 'test:from-seq:' + crypto.randomUUID() + ':'
export const redis = createRedisClient({ url, autoShutdown: false, options: { keyPrefix: prefix } })
export const breaker = createRealtimeBreaker()
export const replay = createDemoReplay(redis, breaker)

export let aggregator
export function createPublishRateAggregator(client, options) {
	aggregator = createAggregator(client, {
		...options,
		channel: prefix + options.channel,
		platformContract: { schemaVersion: 1, adapter: 'test', members: { pressure: { kind: 'object', context: 'worker' } } }
	})
	return aggregator
}
