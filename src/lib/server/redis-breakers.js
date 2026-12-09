import { CircuitBrokenError, createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker'

export const REDIS_BREAKER_RESET_MS = 30_000
const BREAKER_OPTIONS = {
	failureThreshold: 5,
	resetTimeout: REDIS_BREAKER_RESET_MS
}

const transportErrors = new Set([
	'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE',
	'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN'
])

export function isRedisAdmissionUnavailable(error) {
	if (error instanceof CircuitBrokenError) return true
	if (!(error instanceof Error)) return false
	// A half-open probe rethrows the Redis command's failure after reopening
	// the circuit. Preserve server replies (including ACL and schema errors).
	const failure = /** @type {NodeJS.ErrnoException & { service?: string }} */ (error)
	return transportErrors.has(failure.code) ||
		(failure.code === 'OPERATION_TIMEOUT' && failure.service === 'redis') ||
		error.name === 'MaxRetriesPerRequestError'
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
