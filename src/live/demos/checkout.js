// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/checkout - idempotency under concurrent retries.
 *
 * Retry x5 sends five overlapping RPCs for one order intent. Only one
 * increments the counter. Requests using the same key receive the cached
 * result within the TTL, including after a reconnect.
 *
 * Mechanism: live.idempotent({ ttl: 60, store }) wraps the placeOrder
 * RPC with a cluster-shared Redis-backed idempotency store. The client
 * supplies an idempotencyKey per intent (one UUID per "I want to place
 * an order" decision, reused across retries). Identical keys within the
 * ttl window return the cached result without re-running the handler -
 * even when retries land on different replicas, because the store is
 * cluster-shared (Redis SETNX), not per-instance.
 *
 * Counter lives in Redis (INCR) so the value is consistent across
 * replicas; reset uses SET so multi-replica deploys reset to a single
 * known state.
 */

import { live } from 'svelte-realtime/server'
import { checkoutIdempotency as idempotencyStore } from '$lib/server/demo-idempotency'
import { TOPICS } from '$lib/server/topics'
import { publishToEveryScope } from '$lib/server/tenants'
import { redis } from '$lib/server/redis'
import { readRedisSnapshot } from '$lib/server/redis-snapshot'

const COUNT_KEY = 'demos:checkout:count'

export const placeOrder = live.idempotent({ ttl: 60, store: idempotencyStore }, async (ctx) => {
	const count = await redis.redis.incr(COUNT_KEY)
	const result = { count, ts: Date.now() }
	publishToEveryScope(ctx, TOPICS.demoCheckoutCount, 'set', count)
	return result
})

export const count = live.stream(TOPICS.demoCheckoutCount, async () => {
	const v = await readRedisSnapshot(() => redis.redis.get(COUNT_KEY))
	return v === null ? 0 : Number(v)
}, { merge: 'set' })

export const reset = live(async (ctx) => {
	await redis.redis.set(COUNT_KEY, 0)
	publishToEveryScope(ctx, TOPICS.demoCheckoutCount, 'set', 0)
	publishToEveryScope(ctx, TOPICS.demoCheckoutReset, 'set', { name: ctx.user.name })
	return { count: 0 }
})

export const resetNotice = live.stream(TOPICS.demoCheckoutReset, () => null, { merge: 'set' })
