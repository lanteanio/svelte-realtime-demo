// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/pressure - live admission-shedding control panel.
 *
 * The pitch: the destroyer test (test/e2e/destroyer-standalone.js) ramps
 * 10K connections to find the ceiling. With the two-tier
 * admission control wired, the server sheds cleanly long before it
 * falls over. This page makes that visible: a live readout of
 * `platform.pressure`, an in-page load generator, and a list of
 * recent shed decisions.
 *
 * Streams:
 * - `demos:pressure:tick` - 500ms heartbeat publishing the current
 *   pressure snapshot. `merge: 'set'`. Armed at boot by hooks.ws.js, leader-gated inside
 *   the timer body so only one replica publishes the snapshot per
 *   tick - without the gate, two replicas would each publish their
 *   own snapshot to the same global topic at 2 Hz and subscribers
 *   would see jumpy values alternating between two workers' views.
 * - `demos:pressure:shed` - crud merge of recent shed decisions, also
 *   cluster-shared (Redis LIST) so a shed event recorded on any
 *   replica is visible to subscribers on every replica via the
 *   loader and via cluster pub/sub.
 *
 * RPCs:
 * - `generateLoad(count)` - publishes `count` no-op events to
 *   `demos:pressure:noise` (capped at 5000 to keep the demo from
 *   self-DOSing). Checks `ctx.shed('background')` after; if shed,
 *   publishes a real shed event with the actual pressure reason.
 * - `simulateShed()` - always publishes a synthetic shed event,
 *   regardless of actual pressure. Lets the page demonstrate the
 *   surface even when the demo's load isn't enough to drive
 *   PUBLISH_RATE past the admission threshold.
 *
 * Note on `live.cron` vs leader-gated setInterval: live.cron caps at
 * 1 Hz, but the pressure snapshot's natural cadence is 500ms (so the
 * page's sparkline doesn't lag a full second behind real load). The
 * leader-gated setInterval lets us keep sub-second timing while still
 * being a cluster-singleton publisher.
 */

import { live, LiveError } from 'svelte-realtime/server'
import { TOPICS } from '$lib/server/topics'
import { redis, leader } from '$lib/server/redis'
import { publishToEveryScope } from '$lib/server/tenants'
import { loadPressureSnapshot, recordGeneratedPublishes } from '$lib/server/pressure-ticker'
import { pressureFirehose } from '$lib/server/firehoses'

const SHED_MAX = 50
const LOAD_CAP = 5000
const LOAD_WINDOW_MS = 5000
const LOAD_WINDOW_BUDGET = 10_000
const SHED_KEY = 'demos:pressure:shed'

// Single-flight + rolling per-replica budget prevents parallel generateLoad
// storms from driving cluster-wide PUBLISH_RATE shedding while keeping serial
// demo controls (+100, +1000, +5000) responsive.
let activeLoad = false
/** @type {Array<{ at: number, count: number }>} */
const recentLoads = []

function remainingLoadBudget(now) {
	while (recentLoads.length > 0 && now - recentLoads[0].at >= LOAD_WINDOW_MS) {
		recentLoads.shift()
	}
	let used = 0
	for (const entry of recentLoads) used += entry.count
	return Math.max(0, LOAD_WINDOW_BUDGET - used)
}

export const pressureSnapshot = live.stream(
	TOPICS.demoPressureTick,
	loadPressureSnapshot,
	{ merge: 'set', ...pressureFirehose.hooks }
)

export const shedEvents = live.stream(
	TOPICS.demoPressureShed,
	async () => {
		const raws = await redis.redis.lrange(SHED_KEY, 0, -1)
		const out = []
		for (const raw of raws) {
			try { out.push(JSON.parse(raw)) } catch { /* skip corrupt */ }
		}
		return out
	},
	{ merge: 'crud', key: 'id', prepend: true }
)

/**
 * Cluster-shared shed log. LPUSH puts newest first; LTRIM bounds the
 * list at SHED_MAX. The LRANGE between captures any entries the LTRIM
 * is about to drop so subscribers see a 'deleted' event for each.
 */
async function pushShed(ctx, entry) {
	const raw = JSON.stringify(entry)
	const pipeline = redis.redis.multi()
	pipeline.lpush(SHED_KEY, raw)
	pipeline.lrange(SHED_KEY, SHED_MAX, -1)
	pipeline.ltrim(SHED_KEY, 0, SHED_MAX - 1)
	const results = await pipeline.exec()
	const evicted = /** @type {string[]} */ (results?.[1]?.[1] ?? [])
	for (const evictedRaw of evicted) {
		try {
			const dropped = JSON.parse(evictedRaw)
			publishToEveryScope(ctx, TOPICS.demoPressureShed, 'deleted', { id: dropped.id })
		} catch { /* corrupt entry already evicted */ }
	}
	publishToEveryScope(ctx, TOPICS.demoPressureShed, 'created', entry)
}

/**
 * Spread the burst over ~1.5 seconds in 100ms chunks. The adapter's
 * pressure sampler runs at 1 Hz; a single-tick `publishBatched(5000)`
 * spikes `publishCountWindow` to 5000 then resets at the next sample,
 * giving the snapshot publisher one 500ms tick where it could observe
 * the spike - easy to miss on a sparkline. Spreading turns the burst
 * into a sustained rate of `count / 1.5` per second across ~15 chunks,
 * which the sampler reads as the steady rate for the whole window.
 *
 * The `ctx.shed` check fires AFTER the final chunk so it observes the
 * peak rate the burst drove the platform to. A real shed (reason
 * surfaces from the pressure snapshot's `reason` field) appends to the
 * log; a same-tick recovery is normal because the burst stops.
 */
export const generateLoad = live(async (ctx, count) => {
	const safe = Math.min(Math.max(parseInt(count) || 100, 1), LOAD_CAP)
	if (activeLoad) {
		throw new LiveError('RATE_LIMITED', 'A load burst is already running on this replica. Retry shortly.', { retryAfter: 1500 })
	}
	const now = Date.now()
	if (remainingLoadBudget(now) < safe) {
		throw new LiveError('RATE_LIMITED', 'Load generator cooldown active on this replica. Retry in a few seconds.', { retryAfter: 2000 })
	}
	activeLoad = true
	recentLoads.push({ at: now, count: safe })

	// Small bursts (<=200) fire in a single tick so the +100 button
	// stays snappy. Larger bursts spread over ~1.5s in 100ms chunks
	// so the adapter's 1Hz pressure sampler observes a sustained rate
	// across multiple sample windows instead of a microsecond spike
	// that decays before the snapshot publisher's next 500ms tick.
	const SMALL_THRESHOLD = 200
	const SPREAD_MS = 1500
	const CHUNK_MS = 100

	function buildChunk(start, n) {
		const messages = new Array(n)
		for (let i = 0; i < n; i++) {
			messages[i] = {
				topic: TOPICS.demoPressureNoise,
				event: 'tick',
				data: { i: start + i, ts: Date.now() },
				options: { relay: false }
			}
		}
		return messages
	}

	let sent = 0
	try {
		if (safe <= SMALL_THRESHOLD) {
			ctx.platform.publishBatched(buildChunk(0, safe))
			recordGeneratedPublishes(safe)
			sent = safe
		} else {
			const chunks = Math.max(1, Math.round(SPREAD_MS / CHUNK_MS))
			const perChunk = Math.ceil(safe / chunks)
			for (let c = 0; c < chunks && sent < safe; c++) {
				const n = Math.min(perChunk, safe - sent)
				ctx.platform.publishBatched(buildChunk(sent, n))
				recordGeneratedPublishes(n)
				sent += n
				if (c < chunks - 1 && sent < safe) {
					await new Promise((resolve) => setTimeout(resolve, CHUNK_MS))
				}
			}
		}
	} finally {
		activeLoad = false
	}

	// Check pressure AFTER the final chunk so the shed observation
	// reflects the peak the burst drove the platform to.
	const shed = ctx.shed('background')
	const { reason } = ctx.platform.pressure
	if (shed) {
		await pushShed(ctx, {
			id: crypto.randomUUID(),
			ts: Date.now(),
			class: 'background',
			handler: 'generateLoad',
			reason,
			source: 'real'
		})
	}
	return { generated: sent, shed, reason, instanceId: leader.instanceId }
})

export const simulateShed = live(async (ctx) => {
	await pushShed(ctx, {
		id: crypto.randomUUID(),
		ts: Date.now(),
		class: 'background',
		handler: 'simulateShed',
		reason: 'PUBLISH_RATE',
		source: 'simulated'
	})
	return { ok: true }
})

export const clearShedLog = live(async (ctx) => {
	const raws = await redis.redis.lrange(SHED_KEY, 0, -1)
	await redis.redis.del(SHED_KEY)
	for (const raw of raws) {
		try {
			const e = JSON.parse(raw)
			publishToEveryScope(ctx, TOPICS.demoPressureShed, 'deleted', e)
		} catch { /* corrupt entry already gone */ }
	}
	return { cleared: raws.length }
})
