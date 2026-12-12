import assert from 'node:assert/strict'
import { once } from 'node:events'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { connect } from 'svelte-adapter-uws/client'
import { __stream, configure } from 'svelte-realtime/client'
import { live, realtime, setCronPlatform } from 'svelte-realtime/server'
import { createTestEnv } from 'svelte-realtime/testing'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay'
import { loadNotesModule } from '../helpers/notes-module.js'
import { loadBoardDatabase } from '../helpers/board-database.js'
import { boardNotes } from '../../src/lib/client/board-notes.js'
import { BOARD_LIMITS } from '../../src/lib/server/board-capacity.js'
import { shuffleGrid } from '../../src/lib/server/board-layout.js'
import { createNoteSnapshotCache } from '../../src/lib/server/note-snapshot-cache.js'
import { TOPICS } from '../../src/lib/server/topics.js'
import { validateBoardId } from '../../src/lib/server/validate.js'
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
function resume(visitor, path, args, { seq, epoch }) {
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

test('the board resumes edits and arrangements from an idle tenant in publication order', async t => {
	realtime({ tenant: user => user?.tenant ?? null })
	const board = crypto.randomUUID()
	const topic = `board:${board}:notes`
	const acme = `@t/acme/${topic}`
	const env = createTestEnv()
	const replay = createReplay(client, { size: 200, ttl: 60 })
	env.platform.replay = replay
	const original = { note_id: crypto.randomUUID(), board_id: board, x: 5, y: 7, z_index: 0, content: 'First' }
	const other = { ...original, note_id: crypto.randomUUID(), content: 'Second' }
	const initial = [original, ...Array.from({ length: BOARD_LIMITS.board.notes - 1 }, () => ({
		...original, note_id: crypto.randomUUID(), content: 'x'.repeat(750)
	}))]
	let loads = 0
	const { withBoardNoteLock } = await loadBoardDatabase()
	const app = await loadNotesModule({
		live, TOPICS, validateBoardId, withBoardNoteLock, publishNoteRow, shuffleGrid,
		boardNoteSnapshots: createNoteSnapshotCache(),
		listNotes: async () => { loads++; return initial },
		dbBatchUpdateNotes: async positions => positions,
		touchBoard: async () => null, activityEvent: () => ({}), publishToEveryScope() {}
	})
	env.register('layout', { notes: app.notes })

	// Bridge the adapter client to the dispatcher so the real stream retains
	// the view, cursor and epoch while the board subscription is released.
	const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
	let viewer
	let socket
	const previous = setTenantScopeTracker({ isActive: () => Boolean(viewer) })
	let stop
	let connection
	t.after(() => {
		configure({ resumeGraceMs: 0 })
		stop?.()
		connection?.close()
		socket?.terminate()
		server.close()
		viewer?.disconnect()
		setTenantScopeTracker(previous)
		env.cleanup()
		realtime({ tenant: null })
	})
	server.on('connection', ws => {
		socket = ws
		ws.on('message', raw => {
			const message = JSON.parse(String(raw))
			if (message.type === 'unsubscribe' && message.topic === acme) {
				viewer.disconnect()
				viewer = null
			}
			if (message.rpc !== 'layout/notes') return
			viewer = env.connect({ id: 'guest', tenant: 'acme' })
			viewer.onMessage(frame => ws.send(JSON.stringify(frame)))
			viewer.sendRaw(Uint8Array.from(raw).buffer)
		})
	})
	await once(server, 'listening')
	const platform = {
		replay,
		publish(wire, event, data, options) {
			if (wire === acme && viewer) socket.send(JSON.stringify({ topic: wire, event, data, ...options }))
			return true
		}
	}
	const publish = (event, data) => publishNoteRow({ platform }, topic, event, data)
	await publish('created', original)
	connection = connect({ url: 'ws://127.0.0.1:' + server.address().port })
	configure({ resumeGraceMs: 15_000 })
	const stream = __stream('layout/notes', undefined, true)(board)
	let rows
	const watch = () => boardNotes(stream).subscribe(value => { rows = value })
	stop = watch()
	await waitFor(() => rows?.[0]?.content === 'First')
	const first = rows
	const layout = await app.shuffleNotes({ platform }, board)
	await waitFor(() => rows?.[0]?.x === layout[0].x)
	assert.deepEqual(rows, initial.map((note, i) => ({ ...note, ...layout[i] })))
	assert.deepEqual(first, initial)
	for (const wire of [topic, acme, `@t/globex/${topic}`]) {
		const history = await replay.read(wire, 0)
		assert.deepEqual(history.events.map(e => e.event), ['created', 'arranged'])
	}
	const retained = rows.slice(2)
	stop()
	await waitFor(() => viewer === null)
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
