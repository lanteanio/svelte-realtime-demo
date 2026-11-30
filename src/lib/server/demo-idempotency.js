import { createIdempotencyStore } from 'svelte-adapter-uws-extensions/redis/idempotency'
import { redis, breaker } from '$lib/server/redis'
import { metrics } from '$lib/server/metrics'

// A demo resets only its own namespace. Forget uses these same stores to
// remove one owner's cached results in each tenant scope.
function demoStore(keyPrefix, ttl) {
	return createIdempotencyStore(redis, { keyPrefix, ttl, acquireTtl: 30, breaker, metrics })
}

export const chatIdempotency = demoStore('demos:chat:idemp:', 30)
export const flashIdempotency = demoStore('demos:flash:idemp:', 3600)
export const offlineIdempotency = demoStore('demos:offline:idemp:', 3600)
export const checkoutIdempotency = demoStore('demos:checkout:idemp:', 60)
