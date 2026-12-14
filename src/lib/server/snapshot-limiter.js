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
const DEFAULT_MAX_TOPIC_LENGTH = 512

/**
 * @param {{
 *   cooldownMs?: number,
 *   burst?: number,
 *   refillPerSec?: number,
 *   maxTopics?: number,
 *   maxTopicLength?: number,
 *   now?: () => number
 * }} [options]
 */
export function createSnapshotLimiter({
	cooldownMs = DEFAULT_COOLDOWN_MS,
	burst = DEFAULT_BURST,
	refillPerSec = DEFAULT_REFILL_PER_SEC,
	maxTopics = DEFAULT_MAX_TOPICS,
	maxTopicLength = DEFAULT_MAX_TOPIC_LENGTH,
	now = () => performance.now()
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
			if (!ws || typeof ws !== 'object' || typeof topic !== 'string' || topic.length === 0 || topic.length > maxTopicLength) return false
			const ts = now()
			if (!Number.isFinite(ts)) return false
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

			while (state.topics.size > maxTopics) {
				const oldest = state.topics.keys().next().value
				if (oldest === undefined) break
				state.topics.delete(oldest)
			}
			return true
		}
	}
}
