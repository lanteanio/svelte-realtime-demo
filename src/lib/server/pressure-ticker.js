import { TOPICS } from '$lib/server/topics'
import { redis, leader } from '$lib/server/redis'
import { publishPlatformToEveryScope } from '$lib/server/tenants'
import { pressureFirehose } from '$lib/server/firehoses'

const TICK_INTERVAL_MS = 500

const LAST_SNAPSHOT_KEY = 'demos:pressure:last-snapshot'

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

export function recordGeneratedPublishes(count) {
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
	let seeded = false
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
		if (seeded && !pressureFirehose.observed({ platform })) return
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
			seeded = true
			if (generation !== tickerGeneration || !leader.isLeader()) return
			await publishPlatformToEveryScope(platform, TOPICS.demoPressureTick, 'set', payload)
		} catch {
			warn('[pressure] Could not deliver the pressure snapshot. The next tick will retry.')
		} finally {
			inFlight = false
		}
	}, TICK_INTERVAL_MS)
	ticker.unref?.()
	return stopPressureTicker
}

function stopPressureTicker() {
	tickerGeneration++
	if (ticker) clearInterval(ticker)
	ticker = null
}

// New subscribers read the last measurement cached by the leader.
export async function loadPressureSnapshot() {
	const raw = await redis.redis.get(LAST_SNAPSHOT_KEY)
	if (!raw) return null
	try { return JSON.parse(raw) } catch { return null }
}
