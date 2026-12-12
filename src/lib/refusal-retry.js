/**
 * Asking again after a refusal that only holds for a while.
 *
 * A stream the server refused stays failed on a healthy socket, and a refused
 * call stays refused: the client only subscribes or calls again after a
 * reconnect. The server marks the refusals that end by themselves (an open
 * admission circuit, a spent request budget, a full admission queue), and the
 * client marks a request that got no answer in time. These helpers ask again
 * after a cooldown: the server's retryAfter when it names one, otherwise a
 * backoff that doubles from one second, both held between one second and a
 * minute, plus up to a second of jitter so visitors refused together do not
 * all return in the same instant.
 */
import { readable } from 'svelte/store'

const TEMPORARY = new Set(['SERVICE_UNAVAILABLE', 'RATE_LIMITED', 'OVERLOADED', 'TIMEOUT'])

export const MIN_RETRY_MS = 1000
export const MAX_RETRY_MS = 60_000
export const RETRY_JITTER_MS = 1000

/**
 * Whether asking again later can succeed without anything else changing.
 * @param {unknown} error
 */
export function isTemporaryRefusal(error) {
	return TEMPORARY.has(/** @type {any} */ (error)?.code)
}

/**
 * How long to wait before attempt `attempt + 1`, counting from 0.
 * @param {unknown} error
 * @param {number} attempt
 * @param {() => number} [random]
 */
export function refusalDelay(error, attempt, random = Math.random) {
	const asked = /** @type {any} */ (error)?.retryAfter
	const base = typeof asked === 'number' && Number.isFinite(asked) && asked >= 0
		? asked
		: MIN_RETRY_MS * 2 ** Math.min(Math.max(0, attempt), 6)
	return Math.min(MAX_RETRY_MS, Math.max(MIN_RETRY_MS, base)) + random() * RETRY_JITTER_MS
}

/**
 * A stream store that subscribes again after a temporary refusal. It carries
 * the stream's values, `error` and `status`.
 *
 * A stream only asks the server again once its last subscriber has left, so
 * the returned store must be the stream's only subscriber: it holds a single
 * subscription for all of its own subscribers and drops it for the cooldown.
 * Reading `error` or `status` does not count as subscribing.
 *
 * @template T
 * @param {import('svelte/store').Readable<T> & {
 *   error: import('svelte/store').Readable<any>,
 *   status: import('svelte/store').Readable<string>,
 *   phase: import('svelte/store').Readable<string>
 * }} stream
 * @returns {import('svelte/store').Readable<T | undefined> & {
 *   error: import('svelte/store').Readable<any>,
 *   status: import('svelte/store').Readable<string>
 * }}
 */
export function retryRefusedStream(stream) {
	const values = readable(/** @type {T | undefined} */ (undefined), (set) => {
		/** @type {(() => void) | null} */
		let release = stream.subscribe(set)
		/** @type {ReturnType<typeof setTimeout> | undefined} */
		let timer
		let attempt = 0
		let error = null
		const stopError = stream.error.subscribe((next) => { error = next })
		// The error is set before the phase reports the failure.
		const stopPhase = stream.phase.subscribe((phase) => {
			if (phase === 'attached') attempt = 0
			if (phase !== 'failed' || timer !== undefined || !isTemporaryRefusal(error)) return
			release?.()
			release = null
			timer = setTimeout(() => {
				timer = undefined
				release = stream.subscribe(set)
			}, refusalDelay(error, attempt++))
		})
		return () => {
			clearTimeout(timer)
			stopPhase()
			stopError()
			release?.()
		}
	})
	return { subscribe: values.subscribe, error: stream.error, status: stream.status }
}
