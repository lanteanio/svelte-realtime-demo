import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { live, LiveError, realtime, setCronPlatform } from 'svelte-realtime/server'
import { createTestEnv } from 'svelte-realtime/testing'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay'
import { loadNotesModule } from '../helpers/notes-module.js'
import { foldBoardNotes } from '../../src/lib/client/board-notes.js'
import { BOARD_LIMITS, BOARD_WINDOW_EVENTS } from '../../src/lib/server/board-capacity.js'
import { acknowledgeNoteFlush, mergeNoteMutation, reconcileBatchPosition } from '../../src/lib/server/note-buffer.js'
import { createNoteSnapshotCache, observeBoardNoteDelivery } from '../../src/lib/server/note-snapshot-cache.js'
import { TOPICS } from '../../src/lib/server/topics.js'
import * as validation from '../../src/lib/server/validate.js'
import { publishNoteRow, publishToEveryScope, publishTransientToEveryScope } from '../../src/lib/server/tenants.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
const client = createRedisClient({ url: process.env.REDIS_TEST_URL })
after(async () => { await client.redis.quit() })

const SCOPES = [null, 'acme', 'globex']

async function waitFor(check) {
	for (let attempt = 0; attempt < 250; attempt++) {
		if (await check()) return
		await sleep(20)
	}
	assert.fail('condition did not become true')
}

/**
 * One worker running the real notes module against a full board in a
 * stand-in table. The test fires the flush timer itself, and the snapshot
 * clock stands still, so only an invalidation can start another read.
 */
async function boardWorker(t) {
	realtime({ tenant: user => user?.tenant ?? null })
	const env = createTestEnv()
	env.platform.replay = createReplay(client, { ttl: 60, size: 200 })
	setCronPlatform(env.platform)
	const snapshots = createNoteSnapshotCache({ now: () => 0 })
	observeBoardNoteDelivery(env.platform, snapshots)
	t.after(() => { env.cleanup(); realtime({ tenant: null }) })

	const board = crypto.randomUUID()
	let table = Array.from({ length: BOARD_LIMITS.board.notes }, (_, i) => ({
		note_id: crypto.randomUUID(), board_id: board, content: `Note ${i}`,
		x: i * 10, y: i * 5, color: '#fef08a', creator_name: 'Visitor', z_index: i
	}))
	const ids = table.map(row => row.note_id)
	const find = id => table.find(row => row.note_id === id)
	const reads = []
	let hold = null
	let flush = null
	let lock = Promise.resolve()
	const module = await loadNotesModule({
		live, LiveError, TOPICS, ...validation, BOARD_WINDOW_EVENTS,
		publishNoteRow, publishToEveryScope, publishTransientToEveryScope,
		acknowledgeNoteFlush, mergeNoteMutation, reconcileBatchPosition,
		boardNoteSnapshots: snapshots,
		listNotes: async () => {
			const rows = table.map(row => ({ ...row }))
			reads.push({ rows, copy: structuredClone(rows) })
			if (hold) await hold
			return rows
		},
		dbGetNote: async id => {
			const row = find(id)
			return row ? { ...row } : undefined
		},
		dbUpdateNote: async (id, fields, _client, boardId = null) => {
			const row = find(id)
			if (!row || (boardId != null && row.board_id !== boardId)) return null
			for (const key of ['content', 'x', 'y', 'color', 'z_index']) {
				if (fields[key] !== undefined) row[key] = fields[key]
			}
			return { ...row }
		},
		deleteNoteWithUndo: async (_boardId, noteId) => {
			if (!find(noteId)) return null
			table = table.filter(row => row.note_id !== noteId)
			return { token: crypto.randomUUID(), noteId, expiresAt: Date.now() + 30_000 }
		},
		// One writer per board at a time, as the database lock does.
		withBoardNoteLock: (_boardId, write) => {
			const run = lock.then(async () => {
				const commits = []
				const result = await write({}, fn => commits.push(fn))
				for (const commit of commits) await commit()
				return result
			})
			lock = run.catch(() => {})
			return run
		},
		boardWrite: write => write(),
		touchBoard: async () => null,
		activityEvent: () => ({}),
		pruneNoteDeletions: async () => {},
		setInterval: callback => { flush = callback; return { unref() {} } },
		clearInterval: () => {}
	})
	const { notes, moveNote, finishNoteMove, deleteNote } = module
	env.register('board', { notes, moveNote, finishNoteMove, deleteNote })

	// Another replica commits a change and its relay reaches this worker.
	const peer = { platform: env.platform }
	return {
		env, board, ids, reads,
		row: id => find(id),
		hold(promise) { hold = promise },
		flush: () => flush(),
		join(count) {
			return Array.from({ length: count }, (_, i) => env
				.connect({ id: `visitor-${crypto.randomUUID()}`, tenant: SCOPES[i % SCOPES.length] })
				.subscribe('board/notes', board))
		},
		async drag(dragger, noteId, positions) {
			for (const [x, y] of positions) {
				await dragger.call('board/moveNote', board, noteId, x, y)
				// moveNote takes one frame per socket every 8 ms.
				await sleep(10)
			}
		},
		peerMove(id, x, y) {
			const row = find(id)
			Object.assign(row, { x, y })
			return publishNoteRow(peer, TOPICS.notes(board), 'updated', { ...row })
		},
		peerDelete(id) {
			table = table.filter(row => row.note_id !== id)
			return publishNoteRow(peer, TOPICS.notes(board), 'deleted', { note_id: id })
		},
		snapshotsUnchanged() {
			for (const { rows, copy } of reads) assert.deepEqual(rows, copy, 'a join changed the shared snapshot')
		}
	}
}

/** What each joiner shows once its snapshot and any later events are folded. */
async function boards(subscriptions) {
	await Promise.all(subscriptions.map(subscription => subscription.waitFor(Array.isArray, 10_000)))
	return subscriptions.map(subscription => new Map(foldBoardNotes(subscription.value).map(row => [row.note_id, row])))
}

const position = row => row && { x: row.x, y: row.y }

test('joins in every scope share one snapshot read while a note is dragged', async t => {
	const w = await boardWorker(t)
	// The first join in each scope records its replay head and may read once.
	await boards(w.join(SCOPES.length))
	const dragger = w.env.connect({ id: 'dragger', tenant: null })
	const [note] = w.ids
	const reads = w.reads.length

	const during = []
	for (let frame = 1; frame <= 20; frame++) {
		await w.drag(dragger, note, [[600 + frame, 400 + frame]])
		if (frame % 2 === 0) during.push(...w.join(9))
	}
	const seen = await boards(during)
	const latest = await boards(w.join(9))

	assert.equal(w.reads.length, reads, 'drag frames must not start another snapshot read')
	for (const rows of seen) {
		const { x, y } = position(rows.get(note))
		assert.ok(x > 600 && x <= 620 && y - x === -200, `a joiner shows a dragged position, got ${x},${y}`)
	}
	for (const rows of latest) {
		assert.deepEqual(position(rows.get(note)), { x: 620, y: 420 })
		assert.equal(rows.size, w.ids.length)
		assert.deepEqual(position(rows.get(w.ids[1])), position(w.row(w.ids[1])))
	}
	assert.deepEqual(position(w.row(note)), { x: 0, y: 0 }, 'nothing was saved yet')
	w.snapshotsUnchanged()
})

test('a join waiting on the snapshot read gets a move made meanwhile', async t => {
	const w = await boardWorker(t)
	await boards(w.join(SCOPES.length))
	const dragger = w.env.connect({ id: 'dragger', tenant: 'globex' })
	const [, note] = w.ids
	await w.drag(dragger, note, [[500, 500]])
	// A committed change elsewhere on the board ends the snapshot.
	await w.peerMove(w.ids[2], 33, 44)

	let release
	w.hold(new Promise(resolve => { release = resolve }))
	const reads = w.reads.length
	const waiting = w.join(30)
	await waitFor(() => w.reads.length > reads)
	await w.drag(dragger, note, [[650, 450]])
	w.hold(null)
	release()

	for (const rows of await boards(waiting)) {
		assert.deepEqual(position(rows.get(note)), { x: 650, y: 450 })
		assert.deepEqual(position(rows.get(w.ids[2])), { x: 33, y: 44 })
	}
	w.snapshotsUnchanged()
})

test('a note deleted during its drag stays deleted for joiners', async t => {
	const w = await boardWorker(t)
	await boards(w.join(SCOPES.length))
	const dragger = w.env.connect({ id: 'dragger', tenant: null })
	const remover = w.env.connect({ id: 'remover', tenant: 'acme' })
	const [local, remote] = w.ids

	// Deleted on this worker between two frames of its drag.
	await w.drag(dragger, local, [[300, 300], [310, 310]])
	await remover.call('board/deleteNote', w.board, local)
	await assert.rejects(dragger.call('board/moveNote', w.board, local, 320, 320), { code: 'NOT_FOUND' })
	for (const rows of await boards(w.join(6))) {
		assert.equal(rows.has(local), false)
		assert.equal(rows.size, w.ids.length - 1)
	}

	// Deleted on another replica while this worker still holds unsaved frames.
	await sleep(10)
	await w.drag(dragger, remote, [[400, 400], [410, 410]])
	for (const rows of await boards(w.join(3))) assert.deepEqual(position(rows.get(remote)), { x: 410, y: 410 })
	await w.peerDelete(remote)
	for (const rows of await boards(w.join(6))) {
		assert.equal(rows.has(remote), false)
		assert.equal(rows.size, w.ids.length - 2)
	}
	w.snapshotsUnchanged()
})

test('saved, dropped and newer peer positions replace the drag buffer for joiners', async t => {
	const w = await boardWorker(t)
	await boards(w.join(SCOPES.length))
	const dragger = w.env.connect({ id: 'dragger', tenant: null })
	const [note] = w.ids

	await w.drag(dragger, note, [[700, 300], [710, 310]])
	await w.flush()
	assert.deepEqual(position(w.row(note)), { x: 710, y: 310 })
	for (const rows of await boards(w.join(3))) assert.deepEqual(position(rows.get(note)), { x: 710, y: 310 })

	// The saved entry stays on this worker for a while. A later move from
	// another replica must win over it.
	await w.peerMove(note, 900, 100)
	for (const rows of await boards(w.join(3))) assert.deepEqual(position(rows.get(note)), { x: 900, y: 100 })

	await w.drag(dragger, note, [[720, 320]])
	await dragger.call('board/finishNoteMove', w.board, note, 730, 330)
	for (const rows of await boards(w.join(3))) assert.deepEqual(position(rows.get(note)), { x: 730, y: 330 })
	w.snapshotsUnchanged()
})
