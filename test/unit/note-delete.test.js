import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { BOARD_WINDOW_EVENTS } from '../../src/lib/server/board-capacity.js'
import { shuffleGrid } from '../../src/lib/server/board-layout.js'
import { createNoteSnapshotCache } from '../../src/lib/server/note-snapshot-cache.js'
import { publishToEveryScope, publishFinalToEveryScope, publishTransientToEveryScope } from '../../src/lib/server/tenants.js'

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
		live, LiveError, BOARD_WINDOW_EVENTS, publishToEveryScope, publishFinalToEveryScope, publishTransientToEveryScope,
		boardNoteSnapshots,
		withBoardNoteLock: async (_boardId, write) => {
			const before = row
			const txClient = { locked: true }
			const result = await write(txClient)
			if (commitBehavior) {
				try { await commitBehavior() }
				catch (error) { row = before; throw error }
			}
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
		acknowledgeNoteFlush: (entry, version, fresh) => { entry.note = { ...fresh, x: entry.note.x, y: entry.note.y }; if (entry.version === version) entry.dirty = false },
		mergeNoteMutation: (entry, fresh) => { entry.note = { ...fresh, x: entry.note.x, y: entry.note.y } },
		reconcileBatchPosition: () => {}, cascadeColumns: () => [], shuffleGrid,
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
				return await write({ locked: true })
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

test('hydration and each arrangement emit one refreshed snapshot per active scope in hydration order and flush only their board', async () => {
	const boards = ['a', 'a', 'b']
	const rows = boards.map((board_id, index) => ({ board_id, note_id: 'n' + index, x: index, y: index, color: 'blue', creator_name: 'visitor' }))
	const byId = new Map(rows.map(row => [row.note_id, row]))
	const writes = []
	const batches = []
	const h = await handlers({
		dbGetNote: async id => byId.get(id),
		listNotes: async id => rows.filter(row => row.board_id === id),
		dbUpdateNote: async (id, fields) => { writes.push(id); return Object.assign(byId.get(id), fields) },
		dbBatchUpdateNotes: async updates => {
			batches.push(updates.map(update => update.note_id))
			// Deliberately return rows in reversed order to verify snapshot order preservation.
			return updates.map(update => Object.assign(byId.get(update.note_id), update)).reverse()
		},
		cascadeColumns: groups => [...groups].flat().map(note => ({ note_id: note.note_id, x: 0, y: 0 })),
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
		// Flush emitted 3 'updated' (n0), then arrangement emitted 3 'refreshed' (one per scope), never N per-note updates.
		const refreshed = noteEvents.filter(call => call.event === 'refreshed')
		assert.equal(refreshed.length, 3, 'one refreshed event per active scope')
		for (const call of refreshed) {
			assert.deepEqual(call.data.map(note => note.note_id), ['n0', 'n1'])
		}
		assert.equal(activityEvents.length, 3, 'one activity event per active scope')
		assert.deepEqual(writes.splice(0), ['n0'])
	}
	await h.flush()
	assert.ok(writes.includes('n2'), 'the independent timer still persists the other board drag')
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

test('note creation passes the actual writer identity to synchronous fallback storage', async () => {
	const stored = []
	const verifyActive = async () => {}
	const h = await handlers({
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
