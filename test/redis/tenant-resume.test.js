import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createTestServer } from 'svelte-adapter-uws/testing'
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract'
import { connect } from 'svelte-adapter-uws/client'
import { __stream, configure } from 'svelte-realtime/client'
import { createMessage, live, realtime, setCronPlatform } from 'svelte-realtime/server'
import { createTestEnv } from 'svelte-realtime/testing'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub'
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay'
import { evalModule } from '../helpers/gallery-module.js'
import { loadNotesModule } from '../helpers/notes-module.js'
import { loadBoardDatabase } from '../helpers/board-database.js'
import { boardNotes } from '../../src/lib/client/board-notes.js'
import { BOARD_LIMITS } from '../../src/lib/server/board-capacity.js'
import { shuffleGrid } from '../../src/lib/server/board-layout.js'
import { createNoteSnapshotCache, observeBoardNoteDelivery } from '../../src/lib/server/note-snapshot-cache.js'
import { TOPICS } from '../../src/lib/server/topics.js'
import { activityEvent } from '../../src/lib/server/board-activity.js'
import * as validation from '../../src/lib/server/validate.js'
import { publishNoteRow, publishToEveryScope, publishFinalToEveryScope, setTenantScopeTracker } from '../../src/lib/server/tenants.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
const client = createRedisClient({ url: process.env.REDIS_TEST_URL })
after(async () => { await client.redis.quit() })

async function waitFor(check) {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (await check()) return
		await sleep(20)
	}
	assert.fail('condition did not become true')
}

/** Resume from the client's sequence and epoch. A bare sequence requests a fresh snapshot. */
function resume(visitor, path, args, cursor = null) {
	const { seq, epoch } = cursor ?? {}
	const id = `resume-${crypto.randomUUID()}`
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => { stop(); reject(new Error(`${path} resume timed out`)) }, 5000)
		const stop = visitor.onMessage(({ topic, event, data }) => {
			if (topic !== '__rpc' || event !== id || data?.attach) return
			clearTimeout(timer)
			stop()
			resolve(data)
		})
		visitor.sendRaw(new TextEncoder().encode(JSON.stringify({ rpc: path, id, args, stream: true, seq, epoch })).buffer)
	})
}

test('board updates enter every replay log before this worker has any subscribers', async t => {
	realtime({ tenant: user => user?.tenant ?? null })
	const env = createTestEnv()
	t.after(() => { env.cleanup(); realtime({ tenant: null }) })
	env.platform.replay = createReplay(client, { ttl: 60 })
	const frames = []
	const send = env.platform.publish.bind(env.platform)
	env.platform.publish = (topic, event, data, options) => {
		if (topic.includes('board:')) frames.push([topic, options?.seq])
		return send(topic, event, data, options)
	}
	setCronPlatform(env.platform)
	const board = 'a' + crypto.randomUUID().slice(1)
	const deps = { live, TOPICS, ...validation, activityEvent, publishToEveryScope }
	const { activity } = await evalModule('../../src/live/boards/activity.js', deps)
	const { settings, updateSettings } = await evalModule('../../src/live/boards/settings.js', {
		...deps, boardWrite: write => write(), updateBoard: async (board_id, fields) => ({ board_id, ...fields })
	})
	const { notes } = await loadNotesModule(deps)
	env.register('board', {
		activity, settings, notes, updateSettings,
		compact: live((ctx, id) => publishToEveryScope(ctx, TOPICS.notes(id), 'deleted', { note_id: 'retired' }))
	})
	const writer = env.connect({ id: 'guest', tenant: 'acme', name: 'Guest' })
	await writer.call('board/updateSettings', board, { title: 'Renamed' })
	await writer.call('board/compact', board)
	await waitFor(() => frames.length >= 9)
	assert.equal(frames.length, 9)
	for (const suffix of ['activity', 'settings', 'notes']) {
		for (const prefix of ['', '@t/acme/', '@t/globex/']) {
			const wire = prefix + TOPICS[suffix](board)
			assert.deepEqual(frames.filter(([topic]) => topic === wire), [[wire, 1]])
			assert.equal((await env.platform.replay.read(wire, 0)).events.length, 1)
		}
		const denied = await resume(writer, 'board/' + suffix, [board.toUpperCase()])
		assert.equal(denied.code, 'VALIDATION')
	}
	writer.disconnect()
})

test('a visitor resuming in a tenant nobody used meanwhile receives the sequenced events published in between', async (t) => {
	realtime({ tenant: user => user?.tenant ?? null })
	const env = createTestEnv()
	env.platform.replay = createReplay(client, { ttl: 60, maxTopics: 100 })
	setCronPlatform(env.platform)
	const activityTopic = board => `board:${board}:activity`
	const notesTopic = board => `board:${board}:notes`
	env.register('board', {
		activity: live.stream((ctx, board) => activityTopic(board), async () => [], { merge: 'latest', max: 30, replay: true }),
		notes: live.stream((ctx, board) => notesTopic(board), async () => [{ note_id: 'note', x: 0, y: 0 }], { merge: 'crud', key: 'note_id', replay: true }),
		log: live((ctx, board, entry) => publishToEveryScope(ctx, activityTopic(board), 'created', entry)),
		settle: live((ctx, board, note) => { publishFinalToEveryScope(ctx, notesTopic(board), 'updated', note, true) })
	})
	let acmeInUse = true
	const previousTracker = setTenantScopeTracker({ isActive: tenant => tenant !== 'acme' || acmeInUse })
	t.after(() => { setTenantScopeTracker(previousTracker); env.cleanup(); realtime({ tenant: null }) })

	const board = `resume-${crypto.randomUUID()}`
	const acmeActivity = `@t/acme/${activityTopic(board)}`
	const acmeNotes = `@t/acme/${notesTopic(board)}`
	const visitor = env.connect({ id: 'acme-visitor', tenant: 'acme' })
	const activity = visitor.subscribe('board/activity', board)
	const notes = visitor.subscribe('board/notes', board)
	await activity.waitFor(value => Array.isArray(value))
	await notes.waitFor(value => Array.isArray(value))
	const writer = env.connect({ id: 'public-writer', tenant: null })

	await writer.call('board/log', board, { id: 'before', action: 'added a note' })
	await writer.call('board/settle', board, { note_id: 'note', x: 10, y: 20 })
	await activity.waitFor(value => value.some(entry => entry.id === 'before'))
	await notes.waitFor(value => value.some(note => note.x === 10))
	await waitFor(async () => await env.platform.replay.seq(acmeActivity) === 1 && await env.platform.replay.seq(acmeNotes) === 1)
	const seenActivity = await env.platform.replay.read(acmeActivity, 1)
	const seenNotes = await env.platform.replay.read(acmeNotes, 1)

	// The only acme socket goes away and its reconnect grace runs out.
	visitor.disconnect()
	acmeInUse = false
	await writer.call('board/log', board, { id: 'while-away', action: 'tidied the board' })
	await writer.call('board/settle', board, { note_id: 'note', x: 300, y: 400 })
	await waitFor(async () => await env.platform.replay.seq(activityTopic(board)) === 2 && await env.platform.replay.seq(notesTopic(board)) === 2)

	visitor.reconnect()
	acmeInUse = true
	const resumedActivity = await resume(visitor, 'board/activity', [board], seenActivity)
	const resumedNotes = await resume(visitor, 'board/notes', [board], seenNotes)
	assert.equal(resumedActivity.ok, true)
	assert.equal(resumedNotes.ok, true)
	assert.equal(resumedActivity.replay, true)
	assert.equal(resumedNotes.replay, true)
	assert.deepEqual(resumedActivity.data.map(envelope => envelope.data?.id), ['while-away'],
		'the activity resume carries the entry published while acme was idle')
	assert.deepEqual(resumedNotes.data.map(envelope => [envelope.event, envelope.data?.x, envelope.data?.y]), [['updated', 300, 400]],
		'the notes resume carries the position settled while acme was idle')
	writer.disconnect()
	visitor.disconnect()
})

// The bus is activated after each worker installs its local delivery hooks.
async function boardWorker(channel, replay, handler) {
	const server = await createTestServer({ authorizeWireSubscribe: 'strict', handler })
	const bus = createPubSubBus(client, { channel, platformContract: TEST_PLATFORM_CONTRACT })
	Object.assign(server.platform, { replay })
	return { server, bus }
}

async function startWorker({ server, bus }) {
	await bus.activate(server.platform)
	return bus.wrap(server.platform)
}

test('the board handles delayed peer layouts and resumes an idle tenant in publication order', async t => {
	const hooks = realtime({ tenant: user => user?.tenant ?? null })
	const board = crypto.randomUUID()
	const topic = `board:${board}:notes`
	const acme = `@t/acme/${topic}`
	const env = createTestEnv()
	const replay = createReplay(client, { size: 200, ttl: 60 })
	const original = { note_id: crypto.randomUUID(), board_id: board, x: 5, y: 7, z_index: 0, content: 'First' }
	const other = { ...original, note_id: crypto.randomUUID(), content: 'Second' }
	const initial = [original, ...Array.from({ length: BOARD_LIMITS.board.notes - 1 }, () => ({
		...original, note_id: crypto.randomUUID(), content: 'x'.repeat(750)
	}))]
	// Use independent worker caches and an immutable stand-in for the committed
	// rows. Hold B's clock still so a missed invalidation cannot pass by expiry.
	let committed = initial
	let loads = 0
	const cache = createNoteSnapshotCache({ now: () => 1 })
	const { withBoardNoteLock } = await loadBoardDatabase()
	const common = {
		live, TOPICS, ...validation, withBoardNoteLock, publishNoteRow, shuffleGrid,
		touchBoard: async () => null, activityEvent: () => ({}), publishToEveryScope() {},
		dbUpdateNote: async (id, fields) => {
			committed = committed.map(note => note.note_id === id ? { ...note, ...fields } : note)
			return committed.find(note => note.note_id === id)
		}
	}
	const writer = await loadNotesModule({
		...common,
		boardNoteSnapshots: createNoteSnapshotCache(),
		listNotes: async () => committed,
		dbBatchUpdateNotes: async positions => {
			const changes = new Map(positions.map(row => [row.note_id, row]))
			committed = committed.map(note => ({ ...note, ...changes.get(note.note_id) }))
			return positions
		}
	})
	const listNotes = async () => { loads++; return committed }
	const reader = await loadNotesModule({
		...common,
		boardNoteSnapshots: cache, listNotes
	})
	env.register('layout', { notes: reader.notes })

	const channel = 'test:' + board
	const source = await boardWorker(channel, replay, {})
	const peer = await boardWorker(channel, replay, {
		upgrade: () => ({ id: 'guest', tenant: 'acme' }),
		subscribe: hooks.subscribe, subscribeBatch: hooks.subscribeBatch,
		message: createMessage()
	})
	const { server } = peer
	const watching = () => server.platform.subscribers(acme) > 0
	const previous = setTenantScopeTracker({ isActive: watching })
	let stop
	let connection
	t.after(async () => {
		configure({ resumeGraceMs: 0 })
		stop?.()
		connection?.close()
		await Promise.all([source.bus.deactivate(), peer.bus.deactivate()])
		await Promise.all([source.server.close(), server.close()])
		setTenantScopeTracker(previous)
		env.cleanup()
		realtime({ tenant: null })
	})
	observeBoardNoteDelivery(server.platform, cache)
	// Hold every scope at B's inbound bus boundary. No sibling scope can
	// invalidate B's cache before a newcomer asks for the new replay head.
	const receive = server.platform.deliverReceived.bind(server.platform)
	const delayed = []
	server.platform.deliverReceived = (wire, event, data, options) => {
		if (event === 'arranged' || event === 'updated') {
			delayed.push(() => receive(wire, event, data, options))
			return true
		}
		return receive(wire, event, data, options)
	}
	const remote = { platform: await startWorker(source) }
	const platform = await startWorker(peer)
	env.platform.replay = platform.replay
	const publish = (event, data) => publishNoteRow({ platform }, topic, event, data)
	await publish('created', original)
	connection = connect({ url: server.wsUrl, auth: false })
	configure({ resumeGraceMs: 15_000 })
	const stream = __stream('layout/notes', undefined, true)(board)
	let rows = []
	const watch = () => boardNotes(stream).subscribe(value => { rows = value })
	stop = watch()
	await waitFor(() => rows?.[0]?.content === 'First')
	const first = rows
	const received = []
	t.after(connection.events.subscribe(frame => {
		if (frame?.topic === acme) received.push(frame.event)
	}))
	await writer.finishNoteMove(remote, board, original.note_id, 150, 210)
	const layout = await writer.shuffleNotes(remote, board)
	await waitFor(() => delayed.length === 6)
	assert.deepEqual(rows, initial)
	assert.equal(loads, 1)
	const visitor = env.connect({ id: 'newcomer', tenant: 'acme' })
	const joined = await resume(visitor, 'layout/notes', [board])
	visitor.disconnect()
	assert.equal(joined.seq, 3)
	assert.equal(joined.data[0].x, layout[0].x, 'the snapshot already includes the delayed layout')
	assert.deepEqual(joined.data, committed)
	for (const deliver of delayed.splice(0)) deliver()
	await waitFor(() => received.length >= 2)
	assert.deepEqual(received, ['updated', 'arranged'], 'the join must not turn ordered relays into gap notices')
	await waitFor(() => rows?.[0]?.x === layout[0].x)
	assert.deepEqual(rows, initial.map((note, i) => ({ ...note, ...layout[i] })))
	assert.deepEqual(first, initial)
	visitor.reconnect()
	const resumed = await resume(visitor, 'layout/notes', [board], joined)
	visitor.disconnect()
	assert.equal(resumed.replay, true)
	assert.deepEqual(resumed.data, [], 'no event remains to repair an old snapshot at this cursor')
	assert.equal(loads, 2, 'ordered layouts do not trigger a full reload')
	for (const wire of [topic, acme, `@t/globex/${topic}`]) {
		const history = await replay.read(wire, 0)
		assert.deepEqual(history.events.map(e => e.event), ['created', 'updated', 'arranged'])
	}
	// The second layout reaches B after its own newer move.
	const previousLayout = committed
	await writer.shuffleNotes(remote, board)
	await waitFor(() => delayed.length === 3)
	const index = committed.findIndex((note, i) => note.x !== previousLayout[i].x || note.y !== previousLayout[i].y)
	const moved = await reader.finishNoteMove({ platform }, board, committed[index].note_id, 233, 622)
	await waitFor(() => rows?.[index]?.x === moved.x && rows[index].y === moved.y)
	assert.equal(loads, 2, 'the local move needs no extra snapshot')
	for (const deliver of delayed.splice(0)) deliver()
	await waitFor(() => loads === 3 && rows?.every((note, i) => note.x === committed[i].x && note.y === committed[i].y))
	assert.deepEqual(rows, committed, 'the newer move wins and the rest of the layout is restored')

	const retained = rows.slice(2)
	stop()
	await waitFor(() => !watching())
	const readsBeforeResume = loads
	await publish('deleted', { note_id: initial[1].note_id })
	await publish('updated', { ...original, content: 'Edited' })
	await publish('created', other)
	await publish('arranged', { positions: [[original.note_id, 203, 140, 0], [other.note_id, 60, 110, 1]] })
	await publish('updated', { ...other, x: 500, y: 550, z_index: 2 })
	stop = watch()
	await waitFor(() => rows?.at(-1)?.x === 500)
	assert.equal(loads, readsBeforeResume, 'the second subscription used replay')
	assert.deepEqual(rows, [
		{ ...original, content: 'Edited', x: 203, y: 140 },
		...retained,
		{ ...other, x: 500, y: 550, z_index: 2 }
	])
	// A replacement window supersedes all earlier patches.
	await publish('refreshed', [rows[0], rows.at(-1)])
	await waitFor(() => rows?.length === 2)
	await publish('deleted', { note_id: other.note_id })
	await waitFor(() => rows?.length === 1)
	assert.equal(rows[0].content, 'Edited')
})
