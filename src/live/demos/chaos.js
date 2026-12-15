// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/chaos - deterministic chaos with seed + drop rate.
 *
 * The pitch: with a (seed, dropRate) pair, the decision sequence is
 * fully reproducible. Run twice with the same seed; get the same
 * green/red drop pattern. This is the property that
 * `realtime`'s `createTestEnv({ chaos: { dropRate, seed } })` test
 * harness gives you in unit tests - captured here as a runtime
 * surface so you can SEE the determinism before relying on it in
 * a test that asserts "this seq fails this way".
 *
 * Important: this surface is a PEDAGOGICAL re-implementation of the
 * idea, NOT the test harness itself. The actual `createTestEnv`
 * harness lives in `svelte-realtime/testing`, which is not part of
 * the production runtime. Use this page to internalise the model;
 * use `createTestEnv` in your test files for real chaos tests.
 *
 * Architecture:
 * - Per-user state: { seed, dropRate, tickN, deliveredN, rng }
 *   keyed by `ctx.user.id`, bounded by MAX_CHAOS_RUNS. Cleared on
 *   `stopChaos`, on SPA navigation (`onUnsubscribe`), or on final WS
 *   close via `onClose(ws)` wired from `src/hooks.ws.js` (multi-tab safe).
 * - One module-level 100ms `.unref()` ticker runs ONLY while at least one
 *   run is active and stops automatically when `states` empties.
 */

import { live } from 'svelte-realtime/server'
import {
	MAX_CHAOS_RUNS,
	deleteRun,
	setOnEmpty,
	states,
	trackSubscriber,
	untrackSubscriber
} from '$lib/server/chaos-state'
import { TOPICS } from '$lib/server/topics'

const TICK_MS = 100
const HISTORY_MAX = 60

// Mulberry32 - compact, well-distributed, 32-bit-state seedable PRNG.
function makeRng(seedInput) {
	let s = (Number(seedInput) | 0) >>> 0
	return function rng() {
		s = (s + 0x6D2B79F5) >>> 0
		let t = s
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

function nextDecision(state, ts = null) {
	state.tickN++
	const roll = state.rng()
	const dropped = roll < state.dropRate
	if (!dropped) state.deliveredN++
	return {
		id: state.tickN,
		runId: state.runId,
		tickN: state.tickN,
		deliveredN: state.deliveredN,
		dropped,
		roll: Math.round(roll * 1000) / 1000,
		ts
	}
}

/** @type {ReturnType<typeof setInterval> | null} */
let ticker = null
/** @type {any} */
let activePlatform = null

function stopTicker() {
	if (ticker !== null) {
		clearInterval(ticker)
		ticker = null
	}
}

setOnEmpty(stopTicker)

function armTicker(platform) {
	if (platform) activePlatform = platform
	if (ticker !== null || states.size === 0 || !activePlatform) return
	ticker = setInterval(() => {
		if (states.size === 0) {
			stopTicker()
			return
		}
		for (const [userId, state] of states) {
			const topic = TOPICS.demoChaosTick(userId)
			const wireTopic = state.tenantId ? `@t/${state.tenantId}/${topic}` : topic
			activePlatform.publish(wireTopic, 'created', nextDecision(state, Date.now()))
		}
	}, TICK_MS)
	ticker.unref?.()
}

/**
 * Per-user tick stream. Single-arity topic-fn (`(ctx) => topic(...)`)
 * is classified as STATIC by the realtime vite plugin so
 * the client stub is a `StreamStore`, not a `(...args) => StreamStore`
 * factory. Topic is computed server-side from the authenticated
 * `ctx.user.id` - secure-by-construction, no client-tamperable arg.
 */
export const chaosTicks = live.stream(
	(ctx) => TOPICS.demoChaosTick(ctx.user.id),
	async (ctx) => {
		activePlatform = ctx.platform
		trackSubscriber(ctx.ws, ctx.user?.id)
		armTicker(ctx.platform)
		return []
	},
	{
		merge: 'crud',
		key: 'id',
		max: HISTORY_MAX,
		onUnsubscribe: (ctx) => {
			untrackSubscriber(ctx.ws, ctx.user?.id)
		}
	}
)

export const startChaos = live(async (ctx, options) => {
	if (!options || typeof options !== 'object') return { ok: false, error: 'Invalid chaos configuration' }
	const { seed, dropRate } = options
	const seedNum = Number(seed)
	if (!Number.isFinite(seedNum)) return { ok: false, error: 'Invalid seed' }
	if (!states.has(ctx.user.id) && states.size >= MAX_CHAOS_RUNS) {
		return { ok: false, error: 'Too many active chaos runs right now. Please try again shortly.' }
	}
	const drop = Math.max(0, Math.min(1, Number(dropRate) || 0))
	const runId = crypto.randomUUID()
	// A new run reuses tick ids from 1. Replace the mounted CRUD stream before
	// the first new event so old keyed rows/counters cannot masquerade as the
	// new deterministic sequence in another tab or on another replica.
	ctx.publish(TOPICS.demoChaosTick(ctx.user.id), 'refreshed', [])
	// The replacement might stop before sending a single tick. Unlock the
	// tabs controlling the displaced run even in that case.
	deleteRun(ctx.user.id)
	states.set(ctx.user.id, {
		runId,
		tenantId: ctx.tenantId ?? null,
		seed: seedNum | 0,
		dropRate: drop,
		tickN: 0,
		deliveredN: 0,
		rng: makeRng(seedNum)
	})
	armTicker(ctx.platform)
	return { ok: true, runId, seed: seedNum | 0, dropRate: drop }
})

export const stopChaos = live(async (ctx, runId = undefined) => {
	deleteRun(ctx.user.id, runId)
	return { ok: true }
})

export const myChaosState = live(async (ctx) => {
	const s = states.get(ctx.user.id)
	const base = { id: ctx.user?.id ?? null }
	if (!s) return { ...base, running: false }
	// A second tab can keep the run alive past the stream's rolling window.
	// Replay its opening with a separate generator so reading it never moves the ticker.
	const replay = { runId: s.runId, dropRate: s.dropRate, rng: makeRng(s.seed), tickN: 0, deliveredN: 0 }
	return {
		...base,
		running: true,
		runId: s.runId,
		seed: s.seed,
		dropRate: s.dropRate,
		tickN: s.tickN,
		deliveredN: s.deliveredN,
		openingDecisions: Array.from({ length: Math.min(s.tickN, HISTORY_MAX) }, () => nextDecision(replay))
	}
})
