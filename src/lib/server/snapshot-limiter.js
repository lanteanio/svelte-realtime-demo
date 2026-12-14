/**
 * Bounded per-socket rate limiter for `presence-snapshot` and
 * `cursor-snapshot` frames handled in `hooks.ws.js:onUnhandled`.
 *
 * Pairs a per-(ws, type, topic) cooldown (blocking single-topic HGETALL
 * amplification) with a burst-capable per-socket token bucket sized above the
 * 100-board gallery reconnect burst (100 presence + 100 cursor snapshots).
 */

const DEFAULT_COOLDOWN_MS = 250
const DEFAULT_BURST = 240
const DEFAULT_REFILL_PER_SEC = 40
const DEFAULT_MAX_TOPICS = 320

/**
 * @param {{
 *   cooldownMs?: number,
 *   burst?: number,
 *   refillPerSec?: number,
 *   maxTopics?: number,
 *   now?: () => number
 * }} [options]
 */
export function createSnapshotLimiter({
	cooldownMs = DEFAULT_COOLDOWN_MS,
	burst = DEFAULT_BURST,
	refillPerSec = DEFAULT_REFILL_PER_SEC,
	maxTopics = DEFAULT_MAX_TOPICS,
	now = Date.now
} = {}) {
	/** @type {WeakMap<object, { tokens: number, lastRefill: number, topics: Map<string, number> }>} */
	const sockets = new WeakMap()

	return {
		/**
		 * @param {object} ws
		 * @param {string} type
		 * @param {string} topic
		 * @returns {boolean}
		 */
		allow(ws, type, topic) {
			if (!ws || typeof ws !== 'object' || typeof topic !== 'string' || topic.length === 0) return false
			const ts = now()
			let state = sockets.get(ws)
			if (!state) {
				state = { tokens: burst, lastRefill: ts, topics: new Map() }
				sockets.set(ws, state)
			}

			const key = `${type}\0${topic}`
			const prev = state.topics.get(key)
			if (prev !== undefined && ts - prev < cooldownMs) return false

			const elapsedSec = Math.max(0, (ts - state.lastRefill) / 1000)
			if (elapsedSec > 0) {
				state.tokens = Math.min(burst, state.tokens + elapsedSec * refillPerSec)
				state.lastRefill = ts
			}
			if (state.tokens < 1) return false

			state.tokens -= 1
			if (state.topics.has(key)) state.topics.delete(key)
			state.topics.set(key, ts)

			if (state.topics.size > maxTopics) {
				for (const [entryKey, entryTs] of state.topics) {
					if (ts - entryTs >= cooldownMs || state.topics.size > maxTopics) {
						state.topics.delete(entryKey)
					}
					if (state.topics.size <= maxTopics) break
				}
			}
			return true
		}
	}
}
