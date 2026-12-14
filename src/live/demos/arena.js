// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/arena - area-of-interest culling on a smoothed-entity world.
 *
 * The pitch: a 2400x1600 arena with ~150 server-driven NPCs plus every
 * visitor's own dot, but each client only receives the entities inside a
 * 420-unit radius around its own position. The HUD's live ratio
 * ("receiving X of Y") is the whole story: fan-out cost scales with what
 * each player can SEE, not with the world's population.
 *
 * Architecture:
 * - live.smooth() on the static topic demos:arena:main. The pure `apply`
 *   lives in arena.shared.js and is imported by this file AND the page,
 *   so client prediction and the server authority run the same step.
 * - onTick ensures the NPC roster ('npc:0'..'npc:149') and returns true
 *   so the tick never idles; onMissing (the shared `drift`) bounces the
 *   NPCs off the walls between ticks. Spawn and velocity both come from
 *   a hash of the NPC key - no Math.random anywhere in the sim.
 * - interest: { radius, position, lod } is the per-client cull: near
 *   entities every tick, the mid ring every 3rd, the fringe every 6th.
 * - The HUD subscribes to catalog size changes from the authority.
 *
 * Cluster note: platform.smooth (wired in src/hooks.ws.js) makes one
 * replica the topic's tick authority; the others forward commands and
 * relay its updates, and each replica re-culls the relayed frames against
 * its own subscribers - the cull holds on the 4-replica deploy too.
 */

import { live, publish } from 'svelte-realtime/server'
import { TOPICS } from '$lib/server/topics'
import { DEMO_TENANTS } from '$lib/server/tenants'
import { redis } from '$lib/server/redis'
import { apply, drift, spawnFor, hash01, arenaState } from './arena.shared.js'

const TICK_MS = 50
const NPC_COUNT = 150
const NPC_KEYS = Array.from({ length: NPC_COUNT }, (_, i) => 'npc:' + i)

/**
 * NPC starting state: shared spawn plus a hash-derived velocity of
 * 1.5-3 world units per 50ms tick (30-60 units/sec), so every replica
 * computes the same heading for the same key.
 */
function npcSpawn(key) {
	const angle = hash01(key, 3) * Math.PI * 2
	const speed = 1.5 + hash01(key, 4) * 1.5
	return {
		...spawnFor(key),
		vx: Math.cos(angle) * speed,
		vy: Math.sin(angle) * speed,
		npc: true
	}
}

// SmoothWorld exposes the catalog as a snapshot. Sample it once per second
// on the authority, regardless of how many clients are watching the HUD.
const scopes = new Map([null, ...DEMO_TENANTS].map(tenantId => {
	const prefix = tenantId === null ? '' : `@t/${tenantId}/`
	return [prefix + TOPICS.demoArenaMain, {
		tenantId, key: prefix + TOPICS.demoArenaPopulation,
		sampledAt: -Infinity, storedAt: -Infinity, storedSize: -1, size: 0, storing: false
	}]
}))

async function mirrorPopulation(scope, time) {
	const size = scope.size
	if (scope.storing || (scope.storedSize === size && time - scope.storedAt < 60_000)) return
	scope.storing = true
	try {
		await redis.redis.set(scope.key, String(size))
		if (scope.tenantId === null) publish(TOPICS.demoArenaPopulation, 'set', size)
		else live.tenant(scope.tenantId).publish(TOPICS.demoArenaPopulation, 'set', size)
		scope.storedSize = size
		scope.storedAt = time
	} catch {
		// Retry at the next sample. The simulation keeps ticking.
	} finally {
		scope.storing = false
	}
}

export const arena = live.smooth({
	topic: TOPICS.demoArenaMain,
	apply,
	initial: (key) => spawnFor(key),
	tickMs: TICK_MS,
	broadcastHz: 20,
	maxCommandsPerTick: 4,
	queueCap: 32,
	onMissing: drift,
	wire: { state: arenaState },
	onTick(world, time) {
		for (const key of NPC_KEYS) {
			if (world.get(key) === undefined) world.ensure(key, npcSpawn(key))
		}
		const scope = scopes.get(world.topic)
		if (scope && (time < scope.sampledAt || time - scope.sampledAt >= 1000)) {
			scope.sampledAt = time
			scope.size = world.catalog().length
			void mirrorPopulation(scope, time)
		}
		return true
	},
	interest: {
		radius: 420,
		position: (s) => s,
		lod: [
			{ within: 180, rate: 1 },
			{ within: 300, rate: 3 },
			{ within: 420, rate: 6 }
		]
	}
})

async function readPopulation(ctx) {
	const prefix = ctx.tenantId == null ? '' : `@t/${ctx.tenantId}/`
	const scope = scopes.get(prefix + TOPICS.demoArenaMain)
	if (!scope) return 0
	try {
		const raw = await redis.redis.get(scope.key)
		const shared = raw === null ? NaN : Number(raw)
		if (Number.isFinite(shared) && shared >= 0) return shared
	} catch { /* use the local authority's last sample */ }
	return scope.size
}

export const population = live(readPopulation)
export const populationCount = live.stream(TOPICS.demoArenaPopulation, readPopulation, { merge: 'set' })
