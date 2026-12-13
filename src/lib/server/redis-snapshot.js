import { LiveError } from 'svelte-realtime/server'
import { isRedisAdmissionUnavailable, REDIS_BREAKER_RESET_MS } from './redis-breakers.js'

// Reads after admission can lose Redis too. Only repeatable reads use
// this path, so a failed write never signals that it is safe to retry.
export async function readRedisSnapshot(read) {
	try {
		return await read()
	} catch (error) {
		if (!isRedisAdmissionUnavailable(error)) throw error
		throw new LiveError('SERVICE_UNAVAILABLE', 'Live data is temporarily unavailable.', { retryAfter: REDIS_BREAKER_RESET_MS })
	}
}
