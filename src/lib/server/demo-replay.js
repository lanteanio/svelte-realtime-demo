import { TOPICS } from './topics.js'
import { DEMO_TENANTS } from './tenants.js'
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay'

const ticker = TOPICS.demoFromSeqEvents
const tickerTopics = new Set([ticker, ...DEMO_TENANTS.map(tenant => '@t/' + tenant + '/' + ticker)])

// Each sequenced topic keeps its last 200 events for an hour after the last
// publish. Replay expiry is in seconds. The session lifetime is in milliseconds.
// Storage trouble can still allow local fanout to connected visitors.
export function createDemoReplay(redis, breaker) {
	const replay = createReplay(redis, {
		size: 200,
		ttl: 3600,
		localFanoutOnStorageFailure: true,
		breaker
	})
	// Only the replay reader knows that an event came from the buffer.
	// Keep the live broadcast and other topics unchanged.
	const read = replay.read.bind(replay)
	replay.read = async (topic, since, epoch) => {
		const result = await read(topic, since, epoch)
		if (!tickerTopics.has(topic) || !result?.events?.length) return result
		return {
			...result,
			events: result.events.map(event => ({
				...event, data: { ...event.data, tier: 'replay' }
			}))
		}
	}
	return replay
}
