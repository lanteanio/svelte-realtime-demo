import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay'

// Each sequenced topic keeps its last 200 events for an hour after the last
// publish. Replay expiry is in seconds. The session lifetime is in milliseconds.
// Storage trouble can still allow local fanout to connected visitors.
export function createDemoReplay(redis, breaker) {
	return createReplay(redis, {
		size: 200,
		ttl: 3600,
		localFanoutOnStorageFailure: true,
		breaker
	})
}
