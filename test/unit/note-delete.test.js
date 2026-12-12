import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { loadBoardDatabase } from '../helpers/board-database.js'
import { BOARD_LIMITS, BOARD_WINDOW_EVENTS } from '../../src/lib/server/board-capacity.js'
import { shuffleGrid } from '../../src/lib/server/board-layout.js'
import { acknowledgeNoteFlush, mergeNoteMutation, reconcileBatchPosition } from '../../src/lib/server/note-buffer.js'
import { createNoteSnapshotCache } from '../../src/lib/server/note-snapshot-cache.js'
import { publishNoteRow, publishToEveryScope, publishTransientToEveryScope } from '../../src/lib/server/tenants.js'

async function handlers(overrides = {}) {
	let row = { note_id: 'note', board_id: 'board', content: 'Saved', x: 10, y: 20, color: '#fef08a', creator_name: 'Visitor', z_index: 0 }
	const calls = { reads: 0, readClients: [], lists: 0, writes: [], snapshots: [], published: [], deliveries: [], volatileCount: 0 }
	let flush
	let removalFails = false
	let updateBehavior
	let commitBehavior
	const receipt = { token: 'receipt', noteId: 'note', expiresAt: Date.now() + 30_000 }
	const live = Object.assign((handler) => handler, {
		volatile: (handler) => {
			calls.volatileCount++
			handler.__volatileRpc = true
			return handler
		},
		idempotent: (_options, handler) => handler,
		lock: (_options, handler) => handler,
		stream: (_topic, handler) => handler,
		cron: (_schedule, _topic, handler) => handler
	})
	class LiveError extends Error { constructor(code, message) { super(message); this.code = code } }
	const boardNoteSnapshots = createNoteSnapshotCache({ ttlMs: 150 })
	const deps = {
		live, LiveError, BOARD_WINDOW_EVENTS, publishNoteRow, publishToEveryScope, publishTransientToEveryScope,
		boardNoteSnapshots,
		withBoardNoteLock: async (_boardId, write) => {
			const before = row
			const txClient = { locked: true }
			const publications = []
			const result = await write(txClient, fn => publications.push(fn))
			if (commitBehavior) {
				try { await commitBehavior() }
				catch (error) { row = before; throw error }
			}
			for (const publish of publications) await publish()
			return result
		},
		boardWrite: async write => await write(), boardOwnerBinding: ctx => ({ ownerId: ctx.user.id }),
		listNotes: async () => { calls.lists++; return row ? [row] : [] },
		dbGetNote: async (_id, client) => { calls.reads++; calls.readClients.push(client); return row ? { ...row } : null },
		dbCreateNote: async () => row,
		dbUpdateNote: async (_id, fields, _client, boardId = null) => {
			calls.writes.push({ fields, boardId })
			if (updateBehavior) await updateBehavior()
			if (!row) return null
			if (boardId != null && row.board_id !== boardId) return null
			row = { ...row, ...fields }
			return row
		},
		deleteNoteWithUndo: async (boardId, noteId, actorId) => {
			if (removalFails) throw new Error('Delete failed')
			if (!row || row.board_id !== boardId) return null
			calls.snapshots.push({ row: { ...row }, boardId, noteId, actorId })
			row = null
			return receipt
		},
		restoreDeletedNote: async () => null,
		listNoteDeletions: async () => [], pruneNoteDeletions: async () => {},
		dbBatchUpdateNotes: async () => [], touchBoard: async () => null,
		TOPICS: {
			notes: (id) => `notes:${id}`,
			noteMoves: (id) => `moves:${id}`,
			activity: (id) => `activity:${id}`,
			settings: (id) => `settings:${id}`
		},
		acknowledgeNoteFlush, mergeNoteMutation, reconcileBatchPosition, cascadeColumns: () => [], shuffleGrid,
		activityEvent: () => ({}),
		setInterval: (callback) => { flush = callback; return { unref() {} } }, clearInterval: () => {}
	}
	for (const name of ['validateBoardId', 'validateNoteId', 'validateNoteContent', 'validateCoord', 'validateNoteColor', 'validateNoteFields', 'validateZIndex']) deps[name] = (value) => value
	Object.assign(deps, overrides)
	let source = readFileSync(new URL('../../src/live/boards/notes.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter((node) => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = `noteTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	let module
	try {
		module = await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${source}`).toString('base64'))
	} finally { delete globalThis[key] }
	return {
		module, calls, receipt, current: () => row, flush: () => flush(),
		failRemove: () => { removalFails = true },
		onUpdate: (fn) => { updateBehavior = fn },
		onCommit: (fn) => { commitBehavior = fn },
		ctx: {
			user: { id: 'actor', name: 'Visitor' },
			shed: () => false,
			publish: (topic, event, data, options) => {
				calls.published.push([topic, event, data])
				calls.deliveries.push({ scope: null, topic, event, data, options })
			},
			platform: {
				publish: (topic, event, data, options) => {
					const scope = topic.match(/^@t\/([^/]+)\//)?.[1] ?? null
					calls.deliveries.push({ scope, topic, event, data, options })
				}
			},
			tenant: (scope) => ({ publish: (topic, event, data, options) => {
				calls.deliveries.push({ scope, topic, event, data, options })
			} })
		}
	}
}

test('moveNote is volatile, reads DB once on cold miss, and emits minimal unsequenced deltas', async () => {
	const h = await handlers()
	assert.equal(h.module.moveNote.__volatileRpc, true)
	assert.equal(h.calls.volatileCount, 1)

	await h.module.moveNote(h.ctx, 'board', 'note', 410, 320)
	assert.equal(h.calls.reads, 1, 'cold moveNote runs a single ownership SELECT')
	await h.module.moveNote(h.ctx, 'board', 'note', 420, 330)
	assert.equal(h.calls.reads, 1, 'warm moveNote reads no DB rows')

	assert.equal(h.calls.deliveries.length, 6)
	for (const call of h.calls.deliveries) {
		assert.equal(call.options?.seq, false, 'every scope receives unsequenced transient deltas')
		assert.equal(call.event, 'set')
		assert.ok(call.topic.endsWith('moves:board'))
		assert.deepEqual(Object.keys(call.data).sort(), ['note_id', 'x', 'y'])
		assert.equal('content' in call.data, false, 'drag deltas never carry full note bodies')
	}
	assert.deepEqual(h.calls.deliveries.at(-1).data, { note_id: 'note', x: 420, y: 330 })
})

test('happy-path edit, focus, finishNoteMove, and delete skip pre-SELECT while cross-board mutations still throw FORBIDDEN', async () => {
	const h = await handlers()
	await h.module.editNote(h.ctx, 'board', 'note', { content: 'Updated' })
	await h.module.focusNote(h.ctx, 'board', 'note', 5)
	await h.module.finishNoteMove(h.ctx, 'board', 'note', 100, 200)
	assert.equal(h.calls.reads, 0, 'happy-path board-scoped writes issue zero SELECTs')
	assert.deepEqual(h.calls.writes.map(w => w.boardId), ['board', 'board', 'board'])

	await assert.rejects(h.module.editNote(h.ctx, 'other-board', 'note', { content: 'Hijack' }), { code: 'FORBIDDEN' })
	await assert.rejects(h.module.focusNote(h.ctx, 'other-board', 'note', 9), { code: 'FORBIDDEN' })
	await assert.rejects(h.module.finishNoteMove(h.ctx, 'other-board', 'note', 9, 9), { code: 'FORBIDDEN' })
	await assert.rejects(h.module.deleteNote(h.ctx, 'other-board', 'note'), { code: 'FORBIDDEN' })
	assert.equal(h.current().content, 'Updated', 'cross-board mutations leave the note untouched')
	assert.equal(h.calls.readClients.length, 4)
	assert.ok(h.calls.readClients.every(client => client?.locked === true), 'missingNoteError reuses the locked transaction client')

	const readsBeforeDelete = h.calls.reads
	await h.module.deleteNote(h.ctx, 'board', 'note')
	assert.equal(h.calls.reads, readsBeforeDelete, 'happy-path delete issues zero SELECTs')
})

test('arrangement does not deadlock on a pending timer flush waiting for the board lock and writes fresh coords on its own client', async () => {
	let lockHeld = false
	const lockWaiters = []
	let timerFlushStarted = false
	let row = { note_id: 'note', board_id: 'board', content: 'Saved', x: 10, y: 20, color: '#fef08a', creator_name: 'Visitor', z_index: 0 }
	const h = await handlers({
		withBoardNoteLock: async (_boardId, write) => {
			while (lockHeld) {
				await new Promise(resolve => lockWaiters.push(resolve))
			}
			lockHeld = true
			try {
				const publications = []
				const result = await write({ locked: true }, fn => publications.push(fn))
				for (const publish of publications) await publish()
				return result
			} finally {
				lockHeld = false
				lockWaiters.shift()?.()
			}
		},
		listNotes: async (_boardId, client) => {
			// Simulate the 100ms flush timer firing while the arrangement holds the board lock.
			if (client?.locked && !timerFlushStarted) {
				timerFlushStarted = true
				void h.flush()
				await new Promise(resolve => setImmediate(resolve))
			}
			return [{ ...row }]
		},
		dbGetNote: async () => ({ ...row }),
		dbUpdateNote: async (_id, fields) => { row = { ...row, ...fields }; return { ...row } },
		dbBatchUpdateNotes: async (updates) => updates.map(u => Object.assign(row, u)),
		reconcileBatchPosition: (_entry, _version, fresh) => fresh
	})
	await h.module.moveNote(h.ctx, 'board', 'note', 444, 555)
	const result = await h.module.tidyNotes(h.ctx, 'board')
	assert.equal(result[0].x, 444)
	assert.equal(result[0].y, 555)
})

test('concurrent notes joins during an active drag coalesce onto a single listNotes query after flush', async () => {
	let listCalls = 0
	const h = await handlers({
		listNotes: async () => {
			listCalls++
			await new Promise(resolve => setImmediate(resolve))
			return [h.current()]
		}
	})
	await h.module.moveNote(h.ctx, 'board', 'note', 321, 654)
	const joins = await Promise.all(Array.from({ length: 20 }, () => h.module.notes(h.ctx, 'board')))
	assert.equal(listCalls, 1, 'concurrent joins waking from drag flush coalesce onto one DB read')
	assert.ok(joins.every(rows => rows[0].x === 321 && rows[0].y === 654))
})

test('cold moveNote cancelled by concurrent finishNoteMove or deleteNote cannot resurrect stale coordinates', async () => {
	let releaseRead = () => {}
	const h = await handlers({
		dbGetNote: () => new Promise((resolve) => {
			releaseRead = () => resolve({ note_id: 'note', board_id: 'board', content: 'Saved', x: 10, y: 20, color: '#fef08a', creator_name: 'Visitor', z_index: 0 })
		})
	})
	const coldMove = h.module.moveNote(h.ctx, 'board', 'note', 111, 222)
	const finished = await h.module.finishNoteMove(h.ctx, 'board', 'note', 500, 600)
	assert.equal(finished.x, 500)
	assert.equal(finished.y, 600)
	releaseRead()
	await coldMove
	assert.equal(h.calls.deliveries.filter(d => d.topic.endsWith('moves:board')).length, 0, 'cancelled cold move emits no stale delta')
	assert.deepEqual({ x: h.current().x, y: h.current().y }, { x: 500, y: 600 })
})

test('deletion snapshots the latest buffered position before publishing and returning its receipt', async () => {
	const h = await handlers()
	await h.module.moveNote(h.ctx, 'board', 'note', 410, 320)
	assert.equal(await h.module.deleteNote(h.ctx, 'board', 'note'), h.receipt)
	assert.equal(h.calls.snapshots[0].row.x, 410)
	assert.equal(h.calls.snapshots[0].row.y, 320)
	assert.equal(h.calls.snapshots[0].actorId, 'actor')
	assert.ok(h.calls.published.some(([topic, event]) => topic === 'notes:board' && event === 'deleted'))
	const writes = h.calls.writes.length
	await h.flush()
	assert.equal(h.calls.writes.length, writes, 'a deleted cache entry must not flush again')
})

test('a failed deletion leaves the buffered entry available for subsequent movement and flush', async () => {
	const h = await handlers()
	await h.module.moveNote(h.ctx, 'board', 'note', 410, 320)
	h.failRemove()
	await assert.rejects(h.module.deleteNote(h.ctx, 'board', 'note'), /Delete failed/)
	assert.equal(h.calls.published.some(([, event]) => event === 'deleted'), false)
	const reads = h.calls.reads
	await h.module.moveNote(h.ctx, 'board', 'note', 500, 360)
	assert.equal(h.calls.reads, reads, 'failed deletion must restore the detached cache entry')
	await h.flush()
	assert.deepEqual(h.calls.writes.at(-1).fields, { x: 500, y: 360 })
})

test('a locked flush replays the committed position into every active scope and pointer completion publishes the final state', async () => {
	const h = await handlers()
	await h.module.moveNote(h.ctx, 'board', 'note', 410, 320)
	await h.module.moveNote(h.ctx, 'board', 'note', 420, 330)
	assert.equal(h.calls.deliveries.length, 6)
	assert.equal(h.calls.deliveries.every(call => call.options?.seq === false), true)

	await h.flush()
	assert.equal(h.calls.deliveries.length, 9, 'the locked flush replays the committed full row into every active scope including writer')
	assert.deepEqual(h.calls.writes.at(-1).fields, { x: 420, y: 330 })
	assert.deepEqual(h.calls.deliveries.slice(-3).map(call => ({ scope: call.scope, topic: call.topic, x: call.data.x, content: call.data.content })), [
		{ scope: null, topic: 'notes:board', x: 420, content: 'Saved' },
		{ scope: 'acme', topic: 'notes:board', x: 420, content: 'Saved' },
		{ scope: 'globex', topic: 'notes:board', x: 420, content: 'Saved' }
	])
	assert.deepEqual(await h.module.finishNoteMove(h.ctx, 'board', 'note', 420, 330), {
		note_id: 'note', board_id: 'board', content: 'Saved', x: 420, y: 330, color: '#fef08a', creator_name: 'Visitor', z_index: 0
	})
	assert.deepEqual(h.calls.deliveries.slice(-3).map(call => ({
		scope: call.scope, x: call.data.x, y: call.data.y, options: call.options
	})), [
		{ scope: null, x: 420, y: 330, options: undefined },
		{ scope: 'acme', x: 420, y: 330, options: undefined },
		{ scope: 'globex', x: 420, y: 330, options: undefined }
	])
	await h.flush()
	assert.equal(h.calls.deliveries.length, 12, 'a finished drag does not publish from the timer')
})

test('finalization preserves a remote edit and rejects a remote deletion without a stale update', async () => {
	const h = await handlers()
	await h.module.moveNote(h.ctx, 'board', 'note', 410, 320)
	await h.flush()
	await h.module.editNote(h.ctx, 'board', 'note', { content: 'Remote edit' })
	const afterEdit = h.calls.deliveries.length
	await h.flush()
	assert.equal(h.calls.deliveries.length, afterEdit, 'the old cache cannot republish after a remote edit')
	await h.module.finishNoteMove(h.ctx, 'board', 'note', 420, 330)
	assert.equal(h.calls.deliveries.at(-1).data.content, 'Remote edit')
	assert.equal(h.calls.deliveries.at(-1).data.x, 420)

	await h.module.moveNote(h.ctx, 'board', 'note', 430, 340)
	await h.flush()
	await h.module.deleteNote(h.ctx, 'board', 'note')
	const delivered = h.calls.deliveries.length
	await h.flush()
	assert.equal(h.calls.deliveries.length, delivered, 'the old cache cannot republish after a remote delete')
	await assert.rejects(h.module.finishNoteMove(h.ctx, 'board', 'note', 440, 350), { code: 'NOT_FOUND' })
	assert.equal(h.calls.deliveries.length, delivered, 'a deleted note has no delayed update')
})

test('a throwing final publisher neither blocks persistence nor stops another scope or the timer', async (t) => {
	const h = await handlers()
	const warning = t.mock.method(console, 'warn', () => {})
	h.ctx.tenant = scope => ({ publish: (topic, event, data, options) => {
		if (scope === 'acme') throw new Error('publish failed')
		h.calls.deliveries.push({ scope, topic, event, data, options })
	} })
	await h.module.moveNote(h.ctx, 'board', 'note', 410, 320)
	await h.module.finishNoteMove(h.ctx, 'board', 'note', 410, 320)
	assert.deepEqual(h.calls.writes.at(-1).fields, { x: 410, y: 320 })
	assert.equal(h.calls.deliveries.at(-1).scope, 'globex')
	assert.equal(warning.mock.callCount(), 1)
	const delivered = h.calls.deliveries.length
	await h.flush()
	assert.equal(h.calls.deliveries.length, delivered, 'a partial final publication is never retried by the timer')
	assert.deepEqual(h.calls.writes.at(-1).fields, { x: 410, y: 320 })
})

test('a throwing periodic publisher preserves the committed write and does not repeat after the flush', async (t) => {
	const h = await handlers()
	const warning = t.mock.method(console, 'warn', () => {})
	h.ctx.tenant = scope => ({ publish: (topic, event, data, options) => {
		if (scope === 'acme') throw new Error('publish failed')
		h.calls.deliveries.push({ scope, topic, event, data, options })
	} })
	await h.module.moveNote(h.ctx, 'board', 'note', 410, 320)
	await h.flush()
	assert.deepEqual(h.calls.writes.at(-1).fields, { x: 410, y: 320 })
	assert.equal(h.calls.deliveries.at(-1).scope, 'globex')
	assert.equal(warning.mock.callCount(), 1)
	const delivered = h.calls.deliveries.length
	await h.flush()
	assert.equal(h.calls.deliveries.length, delivered)
})

test('a commit failure preserves the dirty generation and recovery context for the next timer', async () => {
	let failCommit = true
	const h = await handlers()
	h.onCommit(() => {
		if (failCommit) {
			failCommit = false
			throw new Error('commit failed')
		}
	})
	await h.module.moveNote(h.ctx, 'board', 'note', 410, 320)
	await h.flush()
	assert.deepEqual(h.calls.writes.map(w => w.fields), [{ x: 410, y: 320 }])
	assert.deepEqual({ x: h.current().x, y: h.current().y }, { x: 10, y: 20 }, 'the rolled-back row is unchanged')
	const deliveredAfterFailure = h.calls.deliveries.length
	await h.flush()
	assert.equal(h.calls.deliveries.length, deliveredAfterFailure + 3, 'the retry retains its recovery context for all active scopes')
	assert.deepEqual(h.calls.writes.map(w => w.fields), [{ x: 410, y: 320 }, { x: 410, y: 320 }])
	assert.deepEqual({ x: h.current().x, y: h.current().y }, { x: 410, y: 320 })
	await h.flush()
	assert.equal(h.calls.writes.length, 2, 'the recovered generation becomes clean only after a successful commit')
})

test('a locked flush publishes fresh row fields with a newer local position', async () => {
	/** @type {() => void} */
	let finish = () => { throw new Error('position write did not start') }
	const h = await handlers()
	h.onUpdate(() => new Promise(resolve => { finish = () => resolve() }))
	await h.module.moveNote(h.ctx, 'board', 'note', 410, 320)
	const flushing = h.flush()
	await new Promise(resolve => setImmediate(resolve))
	await h.module.moveNote(h.ctx, 'board', 'note', 500, 360)
	finish()
	await flushing
	const recovered = h.calls.deliveries.filter(call => call.topic === 'notes:board' && call.options === undefined)
	assert.equal(recovered.length, 3)
	assert.ok(recovered.every(call => call.data.x === 500 && call.data.y === 360))
})

test('an edit after a remote arrangement publishes the latest stored position', async () => {
	const h = await handlers()
	await h.module.moveNote(h.ctx, 'board', 'note', 410, 320)
	await h.flush()
	Object.assign(h.current(), { x: 95, y: 80 })
	const edited = await h.module.editNote(h.ctx, 'board', 'note', { content: 'new' })
	assert.deepEqual([edited.x, edited.y], [95, 80])
	const row = h.calls.published.filter(([topic]) => topic === 'notes:board').at(-1)[2]
	assert.deepEqual([row.x, row.y], [95, 80])
})

test('an arrangement preserves a move arriving during its initial position flush', async () => {
	const h = await handlers({ dbBatchUpdateNotes: async updates => updates })
	await h.module.moveNote(h.ctx, 'board', 'note', 410, 320)
	h.onUpdate(() => h.module.moveNote(h.ctx, 'board', 'note', 500, 360))
	const [reply] = await h.module.tidyNotes(h.ctx, 'board')
	assert.deepEqual([reply.x, reply.y], [500, 360])
	h.onUpdate(null)
	h.calls.deliveries.length = 0
	await h.flush()
	assert.deepEqual(h.calls.writes.at(-1).fields, { x: 500, y: 360 })
	assert.equal(h.calls.deliveries.filter(call => call.topic === 'notes:board').length, 3)
})

test('deletion waits for an in-flight position write before snapshotting', async () => {
	const h = await handlers()
	/** @type {() => void} */
	let finish = () => { throw new Error('position write did not start') }
	h.onUpdate(() => new Promise((resolve) => { finish = () => resolve(undefined) }))
	await h.module.moveNote(h.ctx, 'board', 'note', 410, 320)
	const flushing = h.flush()
	const deleting = h.module.deleteNote(h.ctx, 'board', 'note')
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(h.calls.snapshots.length, 0)
	h.onUpdate(null)
	finish()
	await flushing
	await deleting
	assert.equal(h.calls.snapshots[0].row.x, 410)
})

test('each arrangement emits an updated row per moved note in every scope in hydration order and flushes only its board', async () => {
	const boards = ['a', 'a', 'b']
	const rows = boards.map((board_id, index) => ({ board_id, note_id: 'n' + index, content: 'Note ' + index, x: index, y: index, color: 'blue', creator_name: 'visitor', z_index: 0 }))
	const byId = new Map(rows.map(row => [row.note_id, row]))
	const writes = []
	const batches = []
	let beforeBatch = []
	const h = await handlers({
		dbGetNote: async id => ({ ...byId.get(id) }),
		listNotes: async id => rows.filter(row => row.board_id === id).map(row => ({ ...row })),
		dbUpdateNote: async (id, fields) => { writes.push(id); return { ...Object.assign(byId.get(id), fields) } },
		dbBatchUpdateNotes: async updates => {
			beforeBatch = rows.filter(row => row.board_id === 'a').map(row => ({ ...row }))
			batches.push(updates.map(update => update.note_id))
			// Deliberately return rows in reversed order to verify snapshot order preservation.
			return updates.map(update => ({ ...Object.assign(byId.get(update.note_id), update) })).reverse()
		},
		cascadeColumns: groups => [...groups].flat().map(note => ({ note_id: note.note_id, x: 0, y: 0, z_index: note.z_index })),
		reconcileBatchPosition: (_entry, _version, fresh) => fresh
	})
	assert.deepEqual((await h.module.notes(h.ctx, 'a')).map(note => note.note_id), ['n0', 'n1'])
	for (const arrange of [h.module.tidyNotes, h.module.rearrangeNotes, h.module.shuffleNotes, h.module.groupByAuthor]) {
		await h.module.moveNote(h.ctx, 'b', 'n2', 30, 40)
		await h.module.moveNote(h.ctx, 'a', 'n0', 20, 10)
		const beforePubs = h.calls.deliveries.length
		const result = await arrange(h.ctx, 'a')
		assert.deepEqual(result.map(note => note.note_id), ['n0', 'n1'], 'arrangement preserves hydration order')
		assert.deepEqual(batches.at(-1).sort(), ['n0', 'n1'])
		const emitted = h.calls.deliveries.slice(beforePubs)
		const noteEvents = emitted.filter(call => call.topic === 'notes:a')
		const activityEvents = emitted.filter(call => call.topic === 'activity:a')
		assert.equal(noteEvents.some(call => call.event === 'refreshed'), false, 'an arrangement never replaces the client list')
		// The locked flush first settles the buffered drag of n0 in every scope.
		assert.deepEqual(noteEvents.slice(0, 3).map(call => [call.event, call.data.note_id, call.data.x, call.data.y]),
			[['updated', 'n0', 20, 10], ['updated', 'n0', 20, 10], ['updated', 'n0', 20, 10]])
		const held = new Map(beforeBatch.map(row => [row.note_id, row]))
		const moved = result.filter(position => {
			const row = held.get(position.note_id)
			return row.x !== position.x || row.y !== position.y || row.z_index !== position.z_index
		}).map(position => position.note_id)
		for (const scope of [null, 'acme', 'globex']) {
			const updates = noteEvents.slice(3).filter(call => call.scope === scope)
			assert.deepEqual(updates.map(call => call.event), moved.map(() => 'updated'))
			assert.deepEqual(updates.map(call => call.data.note_id), moved, 'one updated row per moved note, in hydration order')
			for (const call of updates) {
				assert.deepEqual(call.data, byId.get(call.data.note_id), 'each event carries the whole stored row')
			}
		}
		assert.equal(noteEvents.length, 3 + moved.length * 3)
		assert.equal(activityEvents.length, 3, 'one activity event per active scope')
		assert.deepEqual(writes.splice(0), ['n0'])
		for (const position of result) {
			assert.deepEqual(Object.keys(position).sort(), ['note_id', 'x', 'y', 'z_index'], 'the reply carries positions, not note content')
		}
	}

	// Nothing moves on a repeated tidy, so no note event goes out.
	await h.module.tidyNotes(h.ctx, 'a')
	const beforeRepeat = h.calls.deliveries.length
	await h.module.tidyNotes(h.ctx, 'a')
	const repeated = h.calls.deliveries.slice(beforeRepeat)
	assert.equal(repeated.filter(call => call.topic === 'notes:a').length, 0)
	assert.equal(repeated.filter(call => call.topic === 'activity:a').length, 3)

	await h.flush()
	assert.ok(writes.includes('n2'), 'the independent timer still persists the other board drag')
})

test('arranging a content-heavy board publishes no note event above the replay entry limit', async () => {
	const REPLAY_ENTRY_LIMIT = 262_144
	const maximum = BOARD_LIMITS.board.notes
	const rows = Array.from({ length: maximum }, () => ({
		note_id: crypto.randomUUID(), board_id: 'board', content: 'x'.repeat(750),
		x: 200, y: 200, color: '#fef08a', creator_name: 'Visitor', z_index: 0
	}))
	const byId = new Map(rows.map(row => [row.note_id, row]))
	assert.ok(Buffer.byteLength(JSON.stringify(rows)) > REPLAY_ENTRY_LIMIT, 'the board as one payload exceeds the replay entry limit')
	const h = await handlers({
		listNotes: async () => rows.map(row => ({ ...row })),
		dbBatchUpdateNotes: async updates => updates.map(update => ({ ...Object.assign(byId.get(update.note_id), update) })),
		cascadeColumns: groups => [...groups].flat().map((note, index) => ({ note_id: note.note_id, x: 10 + index, y: 10, z_index: 0 }))
	})
	const result = await h.module.rearrangeNotes(h.ctx, 'board')
	assert.equal(result.length, maximum)
	const noteEvents = h.calls.deliveries.filter(call => call.topic === 'notes:board')
	assert.equal(noteEvents.length, maximum * 3, 'every moved note reaches every scope once')
	assert.equal(noteEvents.reduce((bytes, call) => bytes + Buffer.byteLength(JSON.stringify(call.data)), 0),
		3 * rows.reduce((bytes, note) => bytes + Buffer.byteLength(JSON.stringify(note)), 0))
	for (const call of noteEvents) {
		assert.equal(call.event, 'updated')
		assert.ok(Buffer.byteLength(JSON.stringify(call.data)) < REPLAY_ENTRY_LIMIT / 64)
	}
})

test('concurrent notes stream joins coalesce onto a single listNotes query and invalidate on mutation', async () => {
	let release = () => {}
	let listCalls = 0
	const h = await handlers({
		listNotes: () => new Promise((resolve) => {
			listCalls++
			release = () => resolve([{ note_id: 'note', board_id: 'board', content: 'v' + listCalls, x: 10, y: 20 }])
		})
	})
	const pending = Array.from({ length: 25 }, () => h.module.notes(h.ctx, 'board'))
	assert.equal(listCalls, 1, 'concurrent joins share one in-flight query')
	release()
	const results = await Promise.all(pending)
	assert.equal(results.length, 25)
	assert.ok(results.every(rows => rows[0].content === 'v1'))

	// Warm short-TTL hit
	const warm = await h.module.notes(h.ctx, 'board')
	assert.equal(listCalls, 1, 'warm join within short TTL hits cache')
	assert.equal(warm[0].content, 'v1')

	// Local mutation invalidates the snapshot immediately
	await h.module.editNote(h.ctx, 'board', 'note', { content: 'edited' })
	const afterMutation = h.module.notes(h.ctx, 'board')
	assert.equal(listCalls, 2, 'mutation invalidates the cached snapshot')
	release()
	assert.equal((await afterMutation)[0].content, 'v2')
})

test('failed commits publish neither a new note nor an arrangement', async () => {
	const h = await handlers({ dbBatchUpdateNotes: async rows => rows })
	h.onCommit(async () => { throw new Error('commit failed') })
	await assert.rejects(h.module.createNote(h.ctx, 'board', {}), /commit failed/)
	await assert.rejects(h.module.shuffleNotes(h.ctx, 'board'), /commit failed/)
	assert.deepEqual(h.calls.deliveries, [])
})

test('a failed creation relay still attempts all scopes and returns the committed note', async t => {
	const h = await handlers()
	const warning = t.mock.method(console, 'warn', () => {})
	const publish = t.mock.fn((_platform, topic) => {
		if (topic === '@t/acme/notes:board') throw new Error('test relay unavailable')
	})
	const ctx = { ...h.ctx, platform: { replay: { publish } } }
	const result = await h.module.createNote(ctx, 'board', {})
	assert.equal(result.note_id, 'note')
	assert.equal(publish.mock.callCount(), 3)
	assert.equal(warning.mock.callCount(), 1)
})

test('creation holds the lock until each replay scope has the row an arrangement can update', async () => {
	const published = []
	let release = () => {}
	const delayed = new Promise(resolve => { release = () => resolve(undefined) })
	let reached
	const started = new Promise(resolve => { reached = resolve })
	let locked = false
	const h = await handlers({
		withBoardNoteLock: async (_boardId, write) => {
			locked = true
			try {
				const publications = []
				const result = await write('locked-client', fn => publications.push(fn))
				for (const publish of publications) await publish()
				return result
			}
			finally { locked = false }
		},
		dbCreateNote: (_input, client) => {
			assert.equal(client, 'locked-client')
			return { note_id: 'created', board_id: 'board' }
		}
	})
	const ctx = {
		...h.ctx,
		platform: { replay: { publish: async (_platform, topic, event, data) => {
			published.push([topic, event, data.note_id])
			if (topic === '@t/globex/notes:board') {
				reached()
				await delayed
			}
		} } }
	}
	const creating = h.module.createNote(ctx, 'board', {})
	await started
	assert.equal(locked, true)
	release()
	await creating
	assert.equal(locked, false)
	assert.deepEqual(published, ['notes:board', '@t/acme/notes:board', '@t/globex/notes:board'].map(topic => [topic, 'created', 'created']))
})

test('memory queues same-board writers through failed delivery while other boards proceed', { timeout: 5000 }, async () => {
	const { withBoardNoteLock } = await loadBoardDatabase()
	const order = []
	const pending = Promise.withResolvers()
	const started = Promise.withResolvers()
	const first = withBoardNoteLock('board', async (client, afterCommit) => {
		assert.equal(client, null)
		afterCommit(async () => {
			order.push('sending')
			started.resolve(undefined)
			await pending.promise
			throw new Error('delivery failed')
		})
	})
	await started.promise
	const second = withBoardNoteLock('board', () => order.push('second'))
	const third = withBoardNoteLock('board', () => order.push('third'))
	await withBoardNoteLock('other', () => order.push('other'))
	assert.deepEqual(order, ['sending', 'other'])
	pending.resolve(undefined)
	await assert.rejects(first, /delivery failed/)
	await Promise.all([second, third])
	assert.deepEqual(order, ['sending', 'other', 'second', 'third'])
})

test('a memory arrangement flushes dirty coordinates without reacquiring its own lock', { timeout: 5000 }, async () => {
	const { withBoardNoteLock } = await loadBoardDatabase()
	const h = await handlers({ withBoardNoteLock, dbBatchUpdateNotes: async updates => updates })
	await h.module.moveNote(h.ctx, 'board', 'note', 120, 240)
	await h.module.shuffleNotes(h.ctx, 'board')
	await h.flush()
	assert.deepEqual(h.calls.writes, [{ boardId: 'board', fields: { x: 120, y: 240 } }])
})

test('all note operations await even the slowest replay scope before unlocking', async () => {
	let locked = false
	const delivered = []
	const h = await handlers({
		withBoardNoteLock: async (_id, write) => {
			locked = true
			const publications = []
			try {
				const result = await write({ locked: true }, fn => publications.push(fn))
				for (const publish of publications) await publish()
				return result
			} finally { locked = false }
		},
		dbBatchUpdateNotes: async updates => updates,
		restoreDeletedNote: () => ({ note_id: 'note', board_id: 'board' })
	})
	const ctx = {
		...h.ctx,
		platform: { ...h.ctx.platform, replay: { publish: async (_platform, topic, event) => {
			if (topic !== '@t/acme/notes:board') return
			await new Promise(resolve => setImmediate(resolve))
			delivered.push({ event, locked })
		} } }
	}
	await h.module.createNote(ctx, 'board', {})
	await h.module.editNote(ctx, 'board', 'note', { content: 'updated' })
	await h.module.focusNote(ctx, 'board', 'note', 3)
	await h.module.moveNote(ctx, 'board', 'note', 150, 200)
	await h.flush()
	await h.module.finishNoteMove(ctx, 'board', 'note', 170, 200)
	await h.module.shuffleNotes(ctx, 'board')
	await h.module.deleteNote(ctx, 'board', 'note')
	await h.module.undoNoteDeletion(ctx, 'board', 'token')
	assert.deepEqual(delivered, ['created', ...Array(5).fill('updated'), 'deleted', 'created'].map(event => ({ event, locked: true })))
})

test('a session ending during an earlier publication cancels the queued memory write', async () => {
	const { withBoardNoteLock } = await loadBoardDatabase()
	const pending = Promise.withResolvers()
	const earlier = withBoardNoteLock('board', (_client, afterCommit) => afterCommit(() => pending.promise))
	let active = true
	let written = false
	const h = await handlers({
		withBoardNoteLock,
		boardOwnerBinding: ctx => ({
			ownerId: ctx.user.id,
			async verifyActive() {
				if (!active) throw new Error('Session ended')
			}
		}),
		dbCreateNote: () => { written = true; return { note_id: 'created', board_id: 'board' } }
	})
	const creating = h.module.createNote(h.ctx, 'board', {})
	await new Promise(resolve => setImmediate(resolve))
	active = false
	pending.resolve(undefined)
	await earlier
	await assert.rejects(creating, /Session ended/)
	assert.equal(written, false)
	assert.deepEqual(h.calls.deliveries, [])
})

test('note creation passes the actual writer identity to synchronous fallback storage', async () => {
	const { withBoardNoteLock } = await loadBoardDatabase()
	const stored = []
	const verifyActive = async () => {}
	const h = await handlers({
		withBoardNoteLock,
		boardOwnerBinding: ctx => ({ ownerId: ctx.user.id, verifyActive }),
		dbCreateNote: input => { stored.push(input); return { note_id: 'created', board_id: input.boardId } }
	})
	assert.deepEqual(await h.module.createNote(h.ctx, 'board', {}), { note_id: 'created', board_id: 'board' })
	assert.equal(stored[0].ownerId, h.ctx.user.id)
	assert.equal(stored[0].verifyActive, verifyActive)
	assert.equal(stored[0].creatorName, h.ctx.user.name)
})

test('deleting and restoring an older visible note emit its committed window changes', async () => {
	const old = { note_id: 'note', board_id: 'board', content: 'Old' }
	const revealed = { note_id: 'later', board_id: 'board', content: 'Later' }
	const receipt = { token: 'undo', [BOARD_WINDOW_EVENTS]: [
		{ event: 'deleted', note_id: old.note_id }, { event: 'created', note_id: revealed.note_id, note: revealed }
	] }
	const restored = { ...old, [BOARD_WINDOW_EVENTS]: [
		{ event: 'deleted', note_id: revealed.note_id }, { event: 'created', note_id: old.note_id, note: old }
	] }
	const h = await handlers({ deleteNoteWithUndo: () => receipt, restoreDeletedNote: () => restored })
	assert.equal(await h.module.deleteNote(h.ctx, 'board', 'note'), receipt)
	assert.equal(await h.module.undoNoteDeletion(h.ctx, 'board', receipt.token), restored)
	const messages = h.calls.published.filter(([topic]) => topic === 'notes:board')
	assert.deepEqual(messages, [
		['notes:board', 'deleted', { note_id: 'note' }], ['notes:board', 'created', revealed],
		['notes:board', 'deleted', { note_id: 'later' }], ['notes:board', 'created', old]
	])
	assert.equal(h.calls.published.filter(([topic]) => topic === 'activity:board').length, 2)
	receipt[BOARD_WINDOW_EVENTS] = []
	restored[BOARD_WINDOW_EVENTS] = []
	h.calls.published.length = 0
	await h.module.deleteNote(h.ctx, 'board', 'note')
	await h.module.undoNoteDeletion(h.ctx, 'board', receipt.token)
	assert.ok(!h.calls.published.some(([topic]) => topic === 'notes:board'), 'hidden changes leave the visible prefix alone')
	assert.equal(h.calls.published.filter(([topic]) => topic === 'activity:board').length, 2)
})

test('a historic restore too large for one replay entry reaches each scope in order', async () => {
	const notes = Array.from({ length: 180 }, (_, n) => ({ note_id: String(n), content: 'é'.repeat(1000) }))
	const result = { ...notes[90], [BOARD_WINDOW_EVENTS]: [{ event: 'refreshed', notes }] }
	const h = await handlers({ restoreDeletedNote: () => result })
	await h.module.undoNoteDeletion(h.ctx, 'board', 'undo')
	for (const scope of [null, 'acme', 'globex']) {
		const events = h.calls.deliveries.filter(e => e.topic === 'notes:board' && e.scope === scope)
		assert.ok(events.every(e => Buffer.byteLength(JSON.stringify(e.data)) <= 65536))
		assert.equal(events[0].event, 'refreshed')
		assert.ok(events.slice(1).every(e => e.event === 'created'))
		assert.deepEqual(events.flatMap(e => e.data), notes)
	}
})

test('restoring a note into the middle publishes the ordered visible window', async () => {
	const note = { note_id: 'middle', board_id: 'board' }
	const ordered = [{ note_id: 'first' }, note, { note_id: 'last' }]
	const result = { ...note, [BOARD_WINDOW_EVENTS]: [{ event: 'refreshed', notes: ordered }] }
	const h = await handlers({ restoreDeletedNote: () => result })
	await h.module.undoNoteDeletion(h.ctx, 'board', 'undo')
	assert.deepEqual(h.calls.published.filter(([topic]) => topic === 'notes:board'), [
		['notes:board', 'refreshed', ordered]
	])
})
