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
 *   pressure snapshot. `merge: 'set'`. Self-arms on first subscribe
 *   the same way /demos/counter-resume did originally (no static
 *   import of live modules from hooks.ws.js). Leader-gated inside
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
import { publishPlatformToEveryScope, publishToEveryScope } from '$lib/server/tenants'

const TICK_INTERVAL_MS = 500
const SHED_MAX = 50
const LOAD_CAP = 5000

const LAST_SNAPSHOT_KEY = 'demos:pressure:last-snapshot'
const SHED_KEY = 'demos:pressure:shed'

let ticker = null
let tickerGeneration = 0

// Vite's development platform intentionally exposes a zero-valued pressure
// snapshot. Keep the production readout authoritative, but meter this demo's
// own generated events in development so the load control still has honest,
// windowed telemetry instead of pretending the adapter reported a rate.
const USE_DEV_GENERATED_RATE = process.env.NODE_ENV !== 'production'
let devGeneratedCount = 0
let devGeneratedRate = 0
let devGeneratedWindowStartedAt = Date.now()

function recordGeneratedPublishes(count) {
	if (!USE_DEV_GENERATED_RATE) return
	const now = Date.now()
	if (devGeneratedCount === 0 && now - devGeneratedWindowStartedAt >= 1000) {
		devGeneratedWindowStartedAt = now
	}
	devGeneratedCount += count
}

function sampleGeneratedPublishRate(now) {
	if (!USE_DEV_GENERATED_RATE) return 0
	const elapsed = now - devGeneratedWindowStartedAt
	if (elapsed >= 1000) {
		devGeneratedRate = devGeneratedCount * 1000 / elapsed
		devGeneratedCount = 0
		devGeneratedWindowStartedAt = now
	}
	return devGeneratedRate
}

/** @param {*} platform */
function readPressureSnapshot(platform) {
	// Snapshot getter returns a fresh object each call; safe to
	// publish directly. Ignore topPublishers in the demo wire
	// shape - the readout only needs the scalar fields. Heap
	// usage is sampled independently here because the adapter's
	// pressure snapshot only exposes `memoryMB` (RSS). V8 arena
	// occupancy is a separate reading from the adapter's memory wall.
	const snap = platform.pressure
	const mem = process.memoryUsage()
	const heapTotalMB = mem.heapTotal / (1024 * 1024)
	const heapUsedMB = mem.heapUsed / (1024 * 1024)
	const heapPct = mem.heapTotal > 0 ? mem.heapUsed / mem.heapTotal : 0
	const now = Date.now()
	const adapterPublishRate = snap.publishRate ?? 0
	const generatedPublishRate = sampleGeneratedPublishRate(now)
	const useGeneratedRate = USE_DEV_GENERATED_RATE && adapterPublishRate === 0 && generatedPublishRate > 0
	return {
		sampleStatus: 'fresh',
		active: !!snap.active,
		subscriberRatio: snap.subscriberRatio ?? 0,
		publishRate: useGeneratedRate ? generatedPublishRate : adapterPublishRate,
		publishRateSource: useGeneratedRate ? 'generated-load-dev' : 'adapter',
		memoryMB: snap.memoryMB ?? 0,
		heapUsedMB,
		heapTotalMB,
		heapPct,
		reason: snap.reason ?? 'NONE',
		// 0.6 additions to the adapter snapshot. `value` is the 0..1
		// composite pressure scalar; PSI + CFS-throttle only report on
		// Linux cgroups (null elsewhere - the page hides them);
		// backpressure fields expose the socket-buffer axis the
		// closeOnBackpressureLimit knob acts on.
		value: snap.value ?? 0,
		psi: snap.psi ?? null,
		cpuThrottle: snap.cpuThrottle ?? null,
		maxBufferedBytes: snap.maxBufferedBytes ?? 0,
		backpressuredConnections: snap.backpressuredConnections ?? 0,
		ts: now,
		instanceId: leader.instanceId
	}
}

/**
 * Boot-time arm of the per-worker snapshot ticker. Called once per worker
 * from `hooks.ws.js`'s `init({ platform })` so every replica has its
 * snapshot interval running before the first subscriber connects. The
 * leader gate inside the timer body still ensures only the cluster
 * leader actually publishes a snapshot per tick -- the other replicas
 * just hit the early-return path on every fire (a single conditional
 * check; tiny CPU).
 *
 * Arming from the stream loader on first subscribe is not enough. With
 * 4 replicas behind SO_REUSEPORT, a subscribe connection lands on
 * whichever replica the kernel routes it to (uniform); only the
 * leader's interval body actually publishes. A leader without a
 * subscriber would never arm its ticker, the snapshot would never be
 * written to Redis, and the loader would return null forever -- the
 * client's `if (!v) return` guard would then silently skip every
 * emission and the page's `reason` badge would stay at `...`. The
 * pressure stream would be dead after every deploy until a subscriber
 * happened to land on the leader replica (~25% chance per fresh WS on
 * a 4-replica cluster). Arming at boot closes the race deterministically.
 *
 * @param {*} platform - the cluster-aware platform reference captured
 *   in `init({ platform })`.
 */
export function armPressureTicker(platform) {
	if (ticker) return stopPressureTicker
	const generation = ++tickerGeneration
	let lastGood = null
	let nextWarningAt = -Infinity
	let inFlight = false

	function warn(message) {
		const now = performance.now()
		if (now < nextWarningAt) return
		nextWarningAt = now + 60_000
		console.warn(message)
	}

	ticker = setInterval(async () => {
		if (generation !== tickerGeneration || inFlight) return
		if (!leader.isLeader()) {
			lastGood = null
			return
		}
		inFlight = true
		try {
			let payload
			try {
				payload = readPressureSnapshot(platform)
				lastGood = payload
			} catch {
				warn('[pressure] Could not sample pressure readings. The next tick will retry.')
				payload = lastGood
					? { ...lastGood, sampleStatus: 'stale' }
					: { sampleStatus: 'unavailable', ts: null, instanceId: leader.instanceId }
			}

			// Cache the same status that live subscribers receive, including the
			// original measurement time when a previous reading is carried forward.
			try { await redis.redis.set(LAST_SNAPSHOT_KEY, JSON.stringify(payload), 'EX', 30) } catch {}
			if (generation !== tickerGeneration || !leader.isLeader()) return
			await publishPlatformToEveryScope(platform, TOPICS.demoPressureTick, 'set', payload)
		} catch {
			warn('[pressure] Could not deliver the pressure snapshot. The next tick will retry.')
		} finally {
			inFlight = false
		}
	}, TICK_INTERVAL_MS)
	return stopPressureTicker
}

function stopPressureTicker() {
	tickerGeneration++
	if (ticker) clearInterval(ticker)
	ticker = null
}

export const pressureSnapshot = live.stream(
	TOPICS.demoPressureTick,
	async () => {
		// The ticker is armed once per worker at boot from hooks.ws.js's
		// init({ platform }) so the leader is always publishing snapshots
		// regardless of which replica a subscriber lands on. New
		// subscribers' loaders read the latest snapshot from Redis (set
		// by the leader's interval body with a 30s TTL).
		const raw = await redis.redis.get(LAST_SNAPSHOT_KEY)
		if (!raw) return null
		try { return JSON.parse(raw) } catch { return null }
	},
	{ merge: 'set' }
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
	{ merge: 'crud', key: 'id' }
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
				data: { i: start + i, ts: Date.now() }
			}
		}
		return messages
	}

	let sent = 0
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
