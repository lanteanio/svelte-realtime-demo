import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { live, realtime, setCronPlatform } from 'svelte-realtime/server'
import { createTestEnv } from 'svelte-realtime/testing'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay'
import {
	publishToEveryScope,
	publishFinalToEveryScope,
	publishTransientToEveryScope,
	setTenantScopeTracker
} from '../../src/lib/server/tenants.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
const client = createRedisClient({ url: process.env.REDIS_TEST_URL })
const redis = client.redis
const monitorClient = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
after(async () => { await redis.quit(); monitorClient.disconnect() })

async function waitFor(check) {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (await check()) return
		await sleep(20)
	}
	assert.fail('condition did not become true')
}

test('transient shared movement performs zero replay writes and settles final positions in every scope', async (t) => {
	realtime({ tenant: user => user?.tenant ?? null })
	const env = createTestEnv()
	const notesTopicFor = board => `board:${board}:notes`
	const movesTopicFor = board => `board:${board}:moves`
	let workerPublishes = 0
	const unsequenced = []
	const platformPublish = env.platform.publish
	env.platform.publish = (topic, event, data, options) => {
		workerPublishes++
		if (options?.seq === false) unsequenced.push({ topic, event, data })
		return platformPublish.call(env.platform, topic, event, data, options)
	}
	env.platform.replay = createReplay(client, { ttl: 60, maxTopics: 100 })
	setCronPlatform(env.platform)
	env.register('notes', {
		notes: live.stream((ctx, board) => notesTopicFor(board), async () => [], { merge: 'crud', key: 'note_id', replay: true }),
		noteMoves: live.stream((ctx, board) => movesTopicFor(board), async () => null, { merge: 'set', volatile: true }),
		replayAll: live((ctx, board, note) => publishToEveryScope(ctx, notesTopicFor(board), 'updated', note)),
		transient: live.volatile((ctx, board, delta) => publishTransientToEveryScope(ctx, movesTopicFor(board), 'set', delta)),
		settle: live((ctx, board, note) => publishFinalToEveryScope(ctx, notesTopicFor(board), 'updated', note, true))
	})
	t.after(() => { env.cleanup(); realtime({ tenant: null }) })

	let evalsha = 0
	let measuredBoard = null
	let lastMarker
	const monitor = await monitorClient.monitor()
	monitor.on('monitor', (_time, args) => {
		if (args[0]?.toLowerCase() === 'echo') lastMarker = args[1]
		if (measuredBoard && args[0]?.toLowerCase() === 'evalsha' && args.some(arg => String(arg).includes(measuredBoard))) evalsha++
	})
	t.after(() => { monitor.disconnect() })

	// MONITOR delivers on a separate socket. An answered replay read can
	// still have its Lua command queued for delivery to this observer.
	async function drainMonitor() {
		const marker = crypto.randomUUID()
		await redis.echo(marker)
		await waitFor(() => lastMarker === marker)
	}

	for (const writerTenant of [null, 'acme']) {
		const board = `movement-${crypto.randomUUID()}-${writerTenant ?? 'public'}`
		const notesTopic = notesTopicFor(board)
		measuredBoard = board
		const scopes = [null, 'acme', 'globex']
		const observers = scopes.map(tenant => env.connect({ id: `observer-${tenant}`, tenant }))
		const noteSubs = observers.map(observer => observer.subscribe('notes/notes', board))
		const moveSubs = observers.map(observer => observer.subscribe('notes/noteMoves', board))
		await Promise.all(noteSubs.map(subscription => subscription.waitFor(value => Array.isArray(value))))
		await Promise.all(moveSubs.map(subscription => subscription.waitFor(value => value === null)))
		const writer = env.connect({ id: 'writer', tenant: writerTenant })
		workerPublishes = 0
		await writer.call('notes/replayAll', board, { note_id: 'note', x: 0, y: 0 })
		await waitFor(async () => {
			if (workerPublishes !== 3) return false
			for (const scope of scopes) {
				const wireTopic = scope ? `@t/${scope}/${notesTopic}` : notesTopic
				if (await env.platform.replay.seq(wireTopic) !== 1) return false
			}
			return true
		})
		for (const subscription of noteSubs) subscription.events.length = 0
		for (const subscription of moveSubs) subscription.events.length = 0
		workerPublishes = 0
		unsequenced.length = 0
		await drainMonitor()
		evalsha = 0

		await writer.call('notes/transient', board, { note_id: 'note', x: 100, y: 200 })
		await writer.call('notes/transient', board, { note_id: 'note', x: 110, y: 220 })
		await waitFor(() => workerPublishes === 6)
		await drainMonitor()
		assert.equal(evalsha, 0, 'transient drags perform zero Redis replay writes on all scopes')
		assert.equal(unsequenced.length, 6, 'every active scope receives both unsequenced live deltas')
		assert.ok(unsequenced.every(call => call.topic.endsWith(movesTopicFor(board))))
		assert.deepEqual(moveSubs.map(subscription => subscription.events.filter(event => event.event === 'set').length), [2, 2, 2])

		await writer.call('notes/settle', board, { note_id: 'note', x: 110, y: 220 })
		await waitFor(() => workerPublishes === 9 && evalsha === 3)
		assert.deepEqual(noteSubs.map(subscription => subscription.events.filter(event => event.event === 'updated').length), [1, 1, 1])
		for (const scope of scopes) {
			const wireTopic = scope ? `@t/${scope}/${notesTopic}` : notesTopic
			const replayed = await env.platform.replay.since(wireTopic, 0)
			assert.equal(replayed.at(-1).data.x, 110)
			assert.equal(replayed.at(-1).data.y, 220)
		}
		for (const observer of observers) observer.disconnect()
		writer.disconnect()
	}

	// With zero active demo tenants, transient frames publish once (public
	// only) while replayAll and settle still write every scope's sequence.
	const prevTracker = setTenantScopeTracker({ isActive: () => false })
	t.after(() => setTenantScopeTracker(prevTracker))
	const soloBoard = `movement-solo-${crypto.randomUUID()}`
	const soloTopic = notesTopicFor(soloBoard)
	const soloScopes = [soloTopic, `@t/acme/${soloTopic}`, `@t/globex/${soloTopic}`]
	const sequences = () => Promise.all(soloScopes.map(topic => env.platform.replay.seq(topic)))
	measuredBoard = soloBoard
	const pubObserver = env.connect({ id: 'pub-observer', tenant: null })
	const pubNotes = pubObserver.subscribe('notes/notes', soloBoard)
	const pubMoves = pubObserver.subscribe('notes/noteMoves', soloBoard)
	await pubNotes.waitFor(value => Array.isArray(value))
	await pubMoves.waitFor(value => value === null)
	const pubWriter = env.connect({ id: 'pub-writer', tenant: null })
	workerPublishes = 0
	await pubWriter.call('notes/replayAll', soloBoard, { note_id: 'note', x: 0, y: 0 })
	await waitFor(async () => workerPublishes === 3 && (await sequences()).every(seq => seq === 1))
	workerPublishes = 0
	await drainMonitor()
	evalsha = 0
	await pubWriter.call('notes/transient', soloBoard, { note_id: 'note', x: 12, y: 34 })
	await waitFor(() => workerPublishes === 1)
	await drainMonitor()
	assert.equal(evalsha, 0, 'solo public transient move writes zero replay entries and publishes once')
	await pubWriter.call('notes/settle', soloBoard, { note_id: 'note', x: 12, y: 34 })
	await waitFor(() => workerPublishes === 4 && evalsha === 3)
	assert.deepEqual(await sequences(), [2, 2, 2], 'idle tenant scopes still number every settled position')
	pubObserver.disconnect()
	pubWriter.disconnect()
})
