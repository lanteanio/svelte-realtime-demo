import { createAggregateGenerationStore } from 'svelte-adapter-uws-extensions/redis/aggregate-generations'
import { redis } from '$lib/server/redis'

/**
 * The reset generation of the `forget: 'reset'` aggregates (the privacy
 * demo's windows), shared by every replica through Redis, and the issuer of
 * the erasure token each Forget me passes to live.forget. realtime refuses
 * reset aggregates on a cluster without one shared store.
 */
export const aggregateGenerations = createAggregateGenerationStore(redis, { namespace: 'svelte-realtime-demo' })
