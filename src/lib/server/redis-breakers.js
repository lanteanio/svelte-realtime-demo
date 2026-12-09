import { createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker'

export const REDIS_BREAKER_RESET_MS = 30_000
const BREAKER_OPTIONS = {
	failureThreshold: 5,
	resetTimeout: REDIS_BREAKER_RESET_MS
}

export function createRealtimeBreaker() {
	return createCircuitBreaker({
		...BREAKER_OPTIONS,
		onStateChange: (from, to) => console.log(`[redis breaker] ${from} -> ${to}`)
	})
}

export function createSessionBreaker() {
	return createCircuitBreaker(BREAKER_OPTIONS)
}

export const realtimeBreaker = createRealtimeBreaker()
export const sessionBreaker = createSessionBreaker()
