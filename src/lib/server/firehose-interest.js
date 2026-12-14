/**
 * Which simulation firehoses someone, on any replica, is watching.
 *
 * Each worker counts the sockets observing a firehose's outputs from the
 * stream lifecycle hooks, and contributes that count to the extensions'
 * cluster-wide subscriber counts (the publish-rate aggregator's `subjects`).
 * The cron leader asks `observed()` before it simulates, so a firehose nobody
 * watches costs one in-memory read per tick, and an observer on any replica
 * wakes it with that replica's next broadcast.
 *
 * On the cron leader, while the Redis breaker is not healthy or the aggregator
 * has not managed to subscribe yet, `observed()` returns true so the firehose
 * fails open and runs as it would without this gate.
 *
 * A worker joins the aggregator when it gets its first observer or is asked
 * as the leader. On a non-leader worker whose join fails while it still has
 * observers, the join retries with bounded backoff (RETRY_BASE_MS up to
 * RETRY_MAX_MS) until the worker subscribes or its last observer leaves, so
 * watchers on a non-leader replica are reported once Redis recovers without
 * waiting for another subscribe. Once joined it checks every IDLE_LEAVE_MS and
 * leaves when it has had no observer and has not been asked for at least that
 * long, so an idle cluster carries the aggregator on the leader alone. It never
 * leaves while a join is still in flight: the aggregator resets itself
 * synchronously on deactivate, so a later join always starts from a clean slate.
 */

const IDLE_LEAVE_MS = 10_000
const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 5_000

/**
 * @param {{
 *   createAggregator: (subjects: () => Array<{ topic: string, count: number }>) => {
 *     activate(platform: any): Promise<void>,
 *     deactivate(): Promise<void>,
 *     subscribersOf(topic: string): number
 *   },
 *   breaker: { readonly state: string },
 *   onError?: (error: unknown) => void,
 *   now?: () => number
 * }} options
 */
export function createFirehoseInterest({ createAggregator, breaker, onError = report, now = Date.now }) {
	/** @type {Map<string, { topics: Map<string, number>, graceMs: number, lastLocalSeen: number }>} */
	const firehoses = new Map()
	const aggregator = createAggregator(() => {
		const t = now()
		const subjects = []
		for (const [name, entry] of firehoses) {
			const direct = total(entry.topics)
			const count = direct > 0 ? direct : (entry.graceMs > 0 && t - entry.lastLocalSeen < entry.graceMs ? 1 : 0)
			subjects.push({ topic: name, count })
		}
		return subjects
	})
	/** @type {Promise<void> | null} */
	let activation = null
	let subscribed = false
	/** @type {any} */
	let lastPlatform = null
	// The last time this worker was asked as the leader or lost its last
	// observer. While it has observers it is busy regardless.
	let lastBusy = -Infinity
	/** @type {ReturnType<typeof setTimeout> | null} */
	let idleCheck = null
	/** @type {ReturnType<typeof setTimeout> | null} */
	let retryTimer = null
	let retryDelay = RETRY_BASE_MS

	function clearRetry() {
		if (!retryTimer) return
		clearTimeout(retryTimer)
		retryTimer = null
	}

	function scheduleRetry() {
		if (retryTimer || subscribed || activation || observersHere() === 0 || !lastPlatform) return
		const wait = retryDelay
		retryDelay = Math.min(RETRY_MAX_MS, retryDelay * 2)
		retryTimer = setTimeout(() => {
			retryTimer = null
			if (subscribed || activation || observersHere() === 0 || !lastPlatform) return
			activate(lastPlatform)
		}, wait)
		retryTimer.unref?.()
	}

	function activate(platform) {
		if (platform) lastPlatform = platform
		if (activation || subscribed || !lastPlatform) return
		clearRetry()
		/** @type {Promise<void>} */
		let started
		try {
			started = Promise.resolve(aggregator.activate(lastPlatform))
		} catch (error) {
			started = Promise.reject(error)
		}
		const attempt = started.then(
			() => {
				if (activation !== attempt) return
				subscribed = true
				clearRetry()
				scheduleIdleCheck()
			},
			(error) => {
				if (activation === attempt) activation = null
				onError(error)
				if (!subscribed && !activation && observersHere() > 0) scheduleRetry()
			}
		)
		activation = attempt
	}

	function observersHere() {
		const t = now()
		let sum = 0
		for (const entry of firehoses.values()) {
			const direct = total(entry.topics)
			if (direct > 0) sum += direct
			else if (entry.graceMs > 0 && t - entry.lastLocalSeen < entry.graceMs) sum += 1
		}
		return sum
	}

	function scheduleIdleCheck() {
		if (idleCheck) return
		idleCheck = setTimeout(checkIdle, IDLE_LEAVE_MS)
		idleCheck.unref?.()
	}

	function checkIdle() {
		idleCheck = null
		if (!subscribed) return
		if (observersHere() > 0 || now() - lastBusy < IDLE_LEAVE_MS) {
			scheduleIdleCheck()
			return
		}
		activation = null
		subscribed = false
		lastPlatform = null
		clearRetry()
		aggregator.deactivate().catch(onError)
	}

	return {
		/**
		 * Lifecycle hooks and a gate for one firehose. Pass the hooks to the
		 * options of every stream, aggregate or derived output it feeds.
		 * Optional `graceMs` keeps a firehose active across temporary client
		 * disconnects/pauses (e.g. simulate-offline and pause/resume demos)
		 * before idling to zero Redis writes.
		 * @param {string} name
		 * @param {{ graceMs?: number }} [options]
		 */
		firehose(name, { graceMs = 0 } = {}) {
			if (firehoses.has(name)) throw new Error(`firehose interest: ${name} is already registered`)
			/** @type {Map<string, number>} */
			const topics = new Map()
			const entry = { topics, graceMs, lastLocalSeen: -Infinity }
			firehoses.set(name, entry)
			return {
				hooks: {
					onSubscribe(ctx, topic) {
						topics.set(topic, (topics.get(topic) ?? 0) + 1)
						entry.lastLocalSeen = now()
						if (ctx?.platform) lastPlatform = ctx.platform
						if (!retryTimer) activate(ctx?.platform)
					},
					onUnsubscribe(_ctx, topic, remaining) {
						const others = Number(remaining)
						if (others > 0) topics.set(topic, others)
						else topics.delete(topic)
						entry.lastLocalSeen = now()
						if (observersHere() === 0) {
							lastBusy = now()
							clearRetry()
							// Only the last observer leaving permits a later join cycle.
							retryDelay = RETRY_BASE_MS
							if (!subscribed && !activation) lastPlatform = null
						}
					}
				},
				/** Whether anyone in the cluster watches this firehose (or did within graceMs). */
				observed(ctx) {
					lastBusy = now()
					clearRetry()
					activate(ctx?.platform)
					if (!subscribed || breaker.state !== 'healthy') return true
					return aggregator.subscribersOf(name) > 0
				}
			}
		}
	}
}

function total(topics) {
	let sum = 0
	for (const n of topics.values()) sum += n
	return sum
}

let lastReport = -Infinity
function report(error) {
	const t = Date.now()
	if (t - lastReport < 60_000) return
	lastReport = t
	console.error('[firehose-interest] aggregator call failed', { message: error?.message ?? String(error) })
}
