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
 * While the Redis breaker is not healthy, or the aggregator has not managed to
 * subscribe yet, the answer is yes: the firehose then runs exactly as it would
 * without this gate.
 *
 * A worker joins the aggregator when it gets its first observer or is asked
 * as the leader. Once joined it checks every IDLE_LEAVE_MS and leaves when it
 * has had no observer and has not been asked for at least that long, so an
 * idle cluster carries the aggregator on the leader alone. It never leaves
 * while a join is still in flight: the aggregator resets itself synchronously
 * on deactivate, so a later join always starts from a clean slate.
 */

const IDLE_LEAVE_MS = 10_000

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
	/** @type {Map<string, Map<string, number>>} */
	const firehoses = new Map()
	const aggregator = createAggregator(() => {
		const subjects = []
		for (const [name, topics] of firehoses) subjects.push({ topic: name, count: total(topics) })
		return subjects
	})
	/** @type {Promise<void> | null} */
	let activation = null
	let subscribed = false
	// The last time this worker was asked as the leader or lost its last
	// observer. While it has observers it is busy regardless.
	let lastBusy = -Infinity
	/** @type {ReturnType<typeof setTimeout> | null} */
	let idleCheck = null

	function activate(platform) {
		if (activation || !platform) return
		/** @type {Promise<void>} */
		const attempt = aggregator.activate(platform).then(
			() => {
				if (activation !== attempt) return
				subscribed = true
				scheduleIdleCheck()
			},
			(error) => {
				if (activation === attempt) activation = null
				onError(error)
			}
		)
		activation = attempt
	}

	function observersHere() {
		let sum = 0
		for (const topics of firehoses.values()) sum += total(topics)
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
		aggregator.deactivate().catch(onError)
	}

	return {
		/**
		 * Lifecycle hooks and a gate for one firehose. Pass the hooks to the
		 * options of every stream, aggregate or derived output it feeds.
		 * @param {string} name
		 */
		firehose(name) {
			if (firehoses.has(name)) throw new Error(`firehose interest: ${name} is already registered`)
			/** @type {Map<string, number>} */
			const topics = new Map()
			firehoses.set(name, topics)
			return {
				hooks: {
					onSubscribe(ctx, topic) {
						activate(ctx?.platform)
						topics.set(topic, (topics.get(topic) ?? 0) + 1)
					},
					onUnsubscribe(_ctx, topic, remaining) {
						const others = Number(remaining)
						if (others > 0) topics.set(topic, others)
						else topics.delete(topic)
						if (observersHere() === 0) lastBusy = now()
					}
				},
				/** Whether anyone in the cluster watches this firehose. */
				observed(ctx) {
					lastBusy = now()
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
