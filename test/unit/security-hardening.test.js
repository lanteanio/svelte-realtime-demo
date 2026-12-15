import assert from 'node:assert/strict'
import { test } from 'node:test'
import { json } from '@sveltejs/kit'
import { verifyWebhookSignature } from 'svelte-adapter-uws/plugins/webhooks'
import { leader, live, LiveError, redis } from '../fixtures/handler-boundaries.js'
import { evalModule } from '../helpers/gallery-module.js'
import * as arenaSimulation from '../../src/live/demos/arena.shared.js'
import * as shooterSimulation from '../../src/live/demos/shooter.shared.js'
import * as shooterWire from '../../src/live/demos/shooter-wire.js'
import { STRESS_BOARD_TITLE } from '../../src/lib/board-title.js'
import { deploymentHosts, isAcceptableHost } from '../../src/lib/server/origin-policy.js'
import { DEMO_TENANTS } from '../../src/lib/server/tenants.js'
import { TOPICS } from '../../src/lib/server/topics.js'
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

test('both smooth demos register bounded command queues', async () => {
	const { arena } = await evalModule('../../src/live/demos/arena.js', {
		live, TOPICS, DEMO_TENANTS, ...arenaSimulation
	})
	const { shooter } = await evalModule('../../src/live/demos/shooter.js', {
		live, TOPICS, ...shooterSimulation, ...shooterWire
	})
	for (const { maxCommandsPerTick, queueCap, topic } of [arena, shooter]) {
		assert.ok(Number.isInteger(maxCommandsPerTick) && maxCommandsPerTick > 0 && maxCommandsPerTick <= 4, topic)
		assert.ok(Number.isInteger(queueCap) && queueCap > 0 && queueCap <= 32, topic)
	}
})

test('pressure runs one burst at a time and keeps generated messages on the local worker', async () => {
	const { generateLoad } = await evalModule('../../src/live/demos/pressure.js', {
		live, LiveError, TOPICS, leader, pressureFirehose: { hooks: {} },
		loadPressureSnapshot: async () => null, recordGeneratedPublishes() {},
		setTimeout: queueMicrotask
	})
	const sent = []
	const ctx = {
		shed: () => false,
		platform: { pressure: { reason: 'NONE' }, publishBatched: messages => sent.push(...messages) }
	}
	const burst = generateLoad(ctx, 1000)
	await assert.rejects(generateLoad(ctx, 100), { code: 'RATE_LIMITED' })
	assert.equal((await burst).generated, 1000)
	assert.equal((await generateLoad(ctx, 100)).generated, 100)
	assert.equal(sent.length, 1100)
	assert.ok(sent.every(message => message.topic === TOPICS.demoPressureNoise && message.options?.relay === false))
})

test('the webhook sink accepts 16 KiB, rejects larger bodies and resumes after its request window', async t => {
	t.mock.timers.enable({ apis: ['Date'] })
	const { POST } = await evalModule('../../src/routes/api/demos/webhook-sink/+server.js', {
		json, verifyWebhookSignature, redis, process: { env: {} }
	})
	const deliver = (body, source) => POST({
		request: new Request('https://example.test/api/demos/webhook-sink', { method: 'POST', body }),
		getClientAddress: () => source
	})
	const full = '{}'.padEnd(16 * 1024)
	assert.equal((await deliver(full, 'first')).status, 200)
	assert.equal((await deliver(full + ' ', 'first')).status, 413)

	for (let i = 0; i < 60; i++) assert.equal((await deliver('{}', 'second')).status, 200)
	const limited = await deliver('{}', 'second')
	assert.equal(limited.status, 429)
	const seconds = Number(limited.headers.get('retry-after'))
	assert.ok(Number.isInteger(seconds) && seconds > 0)
	t.mock.timers.tick(seconds * 1000)
	assert.equal((await deliver('{}', 'second')).status, 200)
})

test('page responses restrict browser features and require secure transport on HTTPS', async () => {
	const { handle } = await evalModule('../../src/hooks.server.js', {
		deploymentHosts, isAcceptableHost, env: {}, STRESS_BOARD_TITLE,
		ensureBoard: async () => {}, live: { silentTopicWarning() {} }
	})
	for (const protocol of ['http:', 'https:']) {
		const url = new URL(protocol + '//localhost/')
		const request = new Request(url, { headers: { host: url.host } })
		const { headers } = await handle({ event: { url, request }, resolve: () => new Response('Home') })
		assert.equal(headers.get('x-content-type-options'), 'nosniff')
		assert.equal(headers.get('referrer-policy'), 'strict-origin-when-cross-origin')
		const policy = (headers.get('permissions-policy') ?? '').replace(/\s/g, '').split(',')
		for (const feature of ['camera', 'microphone', 'geolocation']) assert.ok(policy.includes(feature + '=()'), feature)
		const transport = headers.get('strict-transport-security')
		if (protocol === 'https:') assert.match(transport, /\bmax-age\s*=\s*[1-9]\d*/i)
		else assert.equal(transport, null)
	}
})
