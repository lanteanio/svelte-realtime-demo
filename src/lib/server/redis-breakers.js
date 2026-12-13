import { CircuitBrokenError, createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker'
import { createDegradationPolicy } from 'svelte-adapter-uws-extensions/degradation'
import { orderRpc, resetRpc } from '../service-notice.js'

export const REDIS_BREAKER_RESET_MS = 30_000
export const degradationPolicy = createDegradationPolicy({
	mitigation: {
		messageKey: 'demo.storage.unavailable',
		messageParams: { action: 'checkout' },
		rpcs: [orderRpc, resetRpc],
		retryAfterMs: REDIS_BREAKER_RESET_MS
	},
	// Pause submissions immediately. Recovery never resubmits an order.
	jitterMs: 0,
	recovery: {
		messageKey: 'demo.storage.restored',
		messageParams: { action: 'checkout' }
	}
})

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
	// A half-open probe rethrows the command's failure after reopening
	// the circuit. Raw ioredis timeouts and disconnects have no code.
	const failure = /** @type {NodeJS.ErrnoException & { service?: string }} */ (error)
	return transportErrors.has(failure.code) ||
		(failure.code === 'OPERATION_TIMEOUT' && failure.service === 'redis') ||
		(error.name === 'Error' && !failure.code && (error.message === 'Command timed out' || error.message === 'Connection is closed.')) ||
		(error.name === 'ReplyError' && /^(?:LOADING|TRYAGAIN|CLUSTERDOWN|MASTERDOWN)\b/.test(error.message)) ||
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

// The bus announces transitions. A new socket may have missed either
// edge, so start it with this worker's current checkout availability.
export function storageSnapshot(state = realtimeBreaker.state) {
	const transition = { from: state, to: state }
	const healthy = state === 'healthy'
	const data = healthy
		? degradationPolicy.onRecovered(transition)
		: degradationPolicy.onDegraded(transition)
	return JSON.stringify({ topic: '__realtime', event: healthy ? 'recovered' : 'degraded', data })
}
