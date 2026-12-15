import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createBoardExistenceCache } from '../../src/lib/server/board-existence-cache.js'
import {
	MAX_CHAOS_RUNS,
	deleteRun,
	onClose,
	setOnEmpty,
	states,
	trackSubscriber,
	untrackSubscriber
} from '../../src/lib/server/chaos-state.js'

test('board existence cache caches positive and negative lookups, dedupes in-flight, and respects TTL and invalidation', async () => {
	let clock = 1000
	let lookups = 0
	const existing = new Set(['board-1'])
	const cache = createBoardExistenceCache(
		async (id) => {
			lookups++
			return existing.has(id) ? { board_id: id } : undefined
		},
		{ ttlMs: 10_000, maxEntries: 3, now: () => clock }
	)

	// Concurrent lookups for the same board share one DB query.
	const [a, b] = await Promise.all([cache.exists('board-1'), cache.exists('board-1')])
	assert.equal(a, true)
	assert.equal(b, true)
	assert.equal(lookups, 1)

	// Cached positive hit stays out of the DB inside TTL.
	assert.equal(await cache.exists('board-1'), true)
	assert.equal(lookups, 1)

	// Negative lookup is cached too, stopping fake-UUID DB floods.
	assert.equal(await cache.exists('missing-1'), false)
	assert.equal(await cache.exists('missing-1'), false)
	assert.equal(lookups, 2)

	// Explicit invalidation forces a fresh read.
	existing.add('missing-1')
	cache.invalidate('missing-1')
	assert.equal(await cache.exists('missing-1'), true)
	assert.equal(lookups, 3)

	// Prime avoids a round trip for newly created boards.
	cache.prime('board-2', true)
	assert.equal(await cache.exists('board-2'), true)
	assert.equal(lookups, 3)

	// Bound maxEntries evicts oldest entries.
	assert.equal(await cache.exists('board-3'), false)
	assert.equal(await cache.exists('board-4'), false)
	assert.equal(lookups, 5)
	existing.delete('board-1')
	assert.equal(await cache.exists('board-1'), false)
	assert.equal(lookups, 6)

	// Advancing past TTL expires cached entries.
	clock += 11_000
	assert.equal(await cache.exists('board-4'), false)
	assert.equal(lookups, 7)

	// An invalidation while a lookup is in flight must not let the stale lookup repopulate the cache.
	let releaseLookup = () => {}
	let slowCalls = 0
	const slowCache = createBoardExistenceCache(
		() => {
			slowCalls++
			if (slowCalls === 1) {
				return new Promise((resolve) => { releaseLookup = () => resolve({ board_id: 'board-slow' }) })
			}
			return Promise.resolve(null)
		},
		{ ttlMs: 10_000, now: () => clock }
	)
	const inflight = slowCache.exists('board-slow')
	slowCache.invalidate('board-slow')
	releaseLookup()
	assert.equal(await inflight, true)
	assert.equal(await slowCache.exists('board-slow'), false)
	assert.equal(slowCalls, 2)
})

test('a late board lookup cannot overwrite a newer answer after clear, eviction or prime', async () => {
	for (const action of ['clear', 'evict', 'prime']) {
		const slow = Promise.withResolvers()
		let calls = 0
		const cache = createBoardExistenceCache(() => ++calls === 1 ? slow.promise : null,
			{ maxEntries: 1, now: () => 1 })
		const first = cache.exists('a')
		if (action === 'prime') cache.prime('a', false)
		else if (action === 'clear') cache.clear()
		else {
			cache.invalidate('a')
			cache.invalidate('b')
			cache.invalidate('c')
		}
		assert.equal(await cache.exists('a'), false)
		slow.resolve({ board_id: 'a' })
		assert.equal(await first, true)
		assert.equal(await cache.exists('a'), false)
		assert.equal(calls, action === 'prime' ? 1 : 2)
	}
})

test('a synchronous prime from inside a lookup takes precedence over that read', async () => {
	const cache = createBoardExistenceCache((id) => {
		assert.equal(id, 'a')
		cache.prime(id, false)
		return { board_id: id }
	})
	assert.equal(await cache.exists('a'), true)
	assert.equal(await cache.exists('a'), false)
})

test('a concurrent reader during lookup startup joins the same query', async () => {
	let peer
	let reads = 0
	const cache = createBoardExistenceCache((id) => {
		if (++reads === 1) peer = cache.exists(id)
		return { board_id: id }
	})
	assert.equal(await cache.exists('a'), true)
	assert.equal(await peer, true)
	assert.equal(reads, 1)
})

test('chaos-state keeps a run alive while a second tab stays subscribed and notifies when empty', () => {
	states.clear()
	let emptyCalls = 0
	setOnEmpty(() => { emptyCalls++ })

	const wsA = { getUserData: () => ({ id: 'user-a' }) }
	const wsB = { getUserData: () => ({ id: 'user-a' }) }
	const run = { runId: 'r1', tenantId: null, seed: 1, dropRate: 0.3, tickN: 0, deliveredN: 0, rng: () => 0 }

	trackSubscriber(wsA, 'user-a')
	trackSubscriber(wsB, 'user-a')
	states.set('user-a', run)

	// Closing tab A must NOT delete the run while tab B is still subscribed.
	onClose(wsA)
	assert.equal(states.has('user-a'), true)
	assert.equal(emptyCalls, 0)

	// Unsubscribing tab B (SPA navigation) clears the run and fires onEmpty.
	untrackSubscriber(wsB, 'user-a')
	assert.equal(states.has('user-a'), false)
	assert.equal(emptyCalls, 1)

	// Direct deleteRun also triggers onEmpty when last entry leaves.
	states.set('user-b', run)
	deleteRun('user-b')
	assert.equal(emptyCalls, 2)
	assert.equal(MAX_CHAOS_RUNS, 512)
	setOnEmpty(null)
})

test('security hardening invariants hold across smooth, pressure, webhook-sink, lobbies, compose, and headers', () => {
	const arena = readFileSync(new URL('../../src/live/demos/arena.js', import.meta.url), 'utf8')
	const shooter = readFileSync(new URL('../../src/live/demos/shooter.js', import.meta.url), 'utf8')
	for (const [name, src] of [['arena.js', arena], ['shooter.js', shooter]]) {
		assert.match(src, /maxCommandsPerTick:\s*4/, `${name} must cap maxCommandsPerTick`)
		assert.match(src, /queueCap:\s*32/, `${name} must cap queueCap`)
	}

	const pressure = readFileSync(new URL('../../src/live/demos/pressure.js', import.meta.url), 'utf8')
	assert.match(pressure, /activeLoad/, 'pressure.js must enforce single-flight generateLoad lock')
	assert.match(pressure, /options:\s*\{\s*relay:\s*false\s*\}/, 'pressure.js must disable cross-replica relay on noise bursts')

	const sink = readFileSync(new URL('../../src/routes/api/demos/webhook-sink/+server.js', import.meta.url), 'utf8')
	assert.match(sink, /MAX_BODY_BYTES\s*=\s*16\s*\*\s*1024/, 'webhook-sink must cap raw body bytes')
	assert.match(sink, /status:\s*413/, 'webhook-sink must return 413 on oversized bodies')
	assert.match(sink, /status:\s*429/, 'webhook-sink must rate-limit floods')

	const lobbies = readFileSync(new URL('../../src/live/demos/lobbies.js', import.meta.url), 'utf8')
	assert.match(lobbies, /MAX_OPEN_TABLES\s*=\s*64/, 'lobbies must cap active enumerable tables')

	const compose = readFileSync(new URL('../../docker-compose.yml', import.meta.url), 'utf8')
	assert.match(compose, /image:\s*certbot\/certbot:v\d+\.\d+\.\d+/, 'docker-compose.yml must pin certbot version')
	assert.match(compose, /DEMO_PRIVACY_SECRET:\s*\$\{DEMO_PRIVACY_SECRET:\?required\}/, 'docker-compose.yml must require DEMO_PRIVACY_SECRET')

	const hooksServer = readFileSync(new URL('../../src/hooks.server.js', import.meta.url), 'utf8')
	assert.match(hooksServer, /x-content-type-options['"],\s*['"]nosniff['"]/)
	assert.match(hooksServer, /referrer-policy['"],\s*['"]strict-origin-when-cross-origin['"]/)
	assert.match(hooksServer, /permissions-policy['"]/)
	assert.match(hooksServer, /strict-transport-security['"]/)
})
