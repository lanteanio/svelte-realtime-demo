// realtime-allow-public -- this anonymous collaborative demo is intentionally public.
/**
 * Note CRUD and arrangement actions - live RPCs and streams.
 *
 * Notes are the sticky notes on a board. Each note has:
 * - Position (x, y) for where it sits on the canvas
 * - Content (text the user types)
 * - Color (one of 6 preset colors)
 * - z_index (stacking order - higher = on top)
 * - creator_name (captured at creation time, not linked to a user account)
 *
 * All mutations publish events to the board's notes topic. Connected
 * clients see changes in real time via the notes stream.
 *
 * The arrangement actions (tidy, rearrange, shuffle, groupByAuthor)
 * update all notes in a single batch SQL query instead of one-by-one,
 * turning N+1 queries into 2 queries (1 read + 1 batch write).
 */

import { live, LiveError } from 'svelte-realtime/server'
import {
	listNotes,
	getNote as dbGetNote,
	createNote as dbCreateNote,
	updateNote as dbUpdateNote,
	deleteNoteWithUndo,
	restoreDeletedNote,
	listNoteDeletions,
	pruneNoteDeletions,
	batchUpdateNotes as dbBatchUpdateNotes,
	touchBoard,
	withBoardNoteLock
} from '$lib/server/db'
import { BOARD_WINDOW_EVENTS } from '$lib/server/board-capacity'
import { boardOwnerBinding } from '$lib/server/board-owner-session'
import { boardWrite } from '$lib/server/board-capacity-metrics'
import { validateBoardId, validateNoteId, validateNoteContent, validateCoord, validateNoteColor, validateNoteFields, validateZIndex } from '$lib/server/validate'
import { TOPICS } from '$lib/server/topics'
import { DEMO_TENANTS, publishToEveryScope, publishFinalToEveryScope, publishTransientToEveryScope } from '$lib/server/tenants'
import { acknowledgeNoteFlush, mergeNoteMutation, reconcileBatchPosition } from '$lib/server/note-buffer'
import { cascadeColumns, shuffleGrid } from '$lib/server/board-layout'
import { activityEvent } from './activity'

// Keep the wire errors in this live module so the client generator includes them.
function writeBoardData(operation) {
	return boardWrite(operation, (code, message) => {
		if (code === 'FULL') throw new LiveError('FULL', message)
		if (code === 'UNAUTHENTICATED') throw new LiveError('UNAUTHENTICATED', message)
		if (code === 'UNAVAILABLE') throw new LiveError('UNAVAILABLE', message)
	})
}

/**
 * Touch the board's last_activity and broadcast the update to the
 * boards list so home page timers refresh. Fire-and-forget - we don't
 * await this because it's not critical to the note operation.
 */
function touch(ctx, boardId) {
	touchBoard(boardId).then(board => {
		if (!board) return
		// Update the home page board list timer
		publishToEveryScope(ctx, TOPICS.boards, 'updated', board)
		// Update the board page header timer. The settings stream uses 'set'
		// merge (replaces the whole object), so we send all fields.
		publishToEveryScope(ctx, TOPICS.settings(boardId), 'set', board)
	}).catch(() => {})
}

/**
 * Verify that a note exists and belongs to the specified board.
 * Prevents cross-board note manipulation.
 */
async function verifyNoteOwnership(noteId, boardId) {
	validateNoteId(noteId)
	validateBoardId(boardId)
	const existing = await dbGetNote(noteId)
	if (!existing) throw new LiveError('NOT_FOUND', 'Note not found')
	if (existing.board_id !== boardId) throw new LiveError('FORBIDDEN', 'Note does not belong to this board')
}

// --- Single-note operations ---

/**
 * Create a note on the canvas.
 *
 * Wrapped in live.idempotent: a client that double-clicks the canvas in
 * quick succession or retries through a flaky reconnect with the same
 * idempotencyKey gets one note, not two. Short TTL because two notes a
 * minute apart in the same spot are almost always intentional.
 */
export const createNote = live.idempotent({ ttl: 60 }, async (ctx, boardId, { content, x, y, color }) => {
	validateBoardId(boardId)
	const note = await writeBoardData(() => dbCreateNote({
		boardId,
		content: validateNoteContent(content ?? ''),
		x: validateCoord(x ?? 200, 'x'),
		y: validateCoord(y ?? 200, 'y'),
		color: validateNoteColor(color ?? '#fef08a'),
		creatorName: ctx.user.name,
		...boardOwnerBinding(ctx)
	}))
	publishToEveryScope(ctx, TOPICS.notes(boardId), 'created', note)
	publishToEveryScope(ctx, TOPICS.activity(boardId), 'created', activityEvent(ctx, 'added a note'))
	touch(ctx, boardId)
	return note
})

/**
 * In-flight drag buffer + DB-write batcher.
 *
 * moveNote can fire at the client's display-refresh rate (60-120Hz) per
 * active drag. Running verifyNoteOwnership + UPDATE on every call would
 * issue ~240 postgres queries/sec per drag, saturating the pool and
 * stalling observers behind the queue.
 *
 * Same pattern the extensions cursor plugin uses (snapshotIntervalMs):
 * keep the latest position in memory, broadcast every move at full rate
 * (so observers see smooth motion), and flush the latest x/y to postgres
 * on a 100ms timer regardless of inbound rate. 120Hz client drag
 * collapses to ~10 UPDATEs/sec per active note.
 *
 * The writer's scope replays every movement frame. The other shared scopes
 * receive unsequenced live frames. Each locked dirty flush replays the committed
 * row fields with the latest local position for reconnect recovery. Pointer
 * completion performs the final replayed publication under the same lock.
 *
 * Entries are LOCAL to this replica. Cross-replica edits (editNote /
 * recolor / etc) invalidate locally via _invalidateNoteCache(noteId);
 * the next moveNote on this replica re-fetches the fresh row. Inflight
 * drags briefly publish stale non-position fields when a foreign edit
 * lands, but the window is bounded by the time-to-next-moveNote on the
 * dragging replica (<16ms at 120Hz drag).
 */
const _noteCache = new Map() // noteId -> { boardId, note, dirty, version, flushPromise, lastTouch, ctx }
const _FLUSH_INTERVAL_MS = 100
const _CACHE_TTL_MS = 10_000
let _flushTimer = null
let _lastFlushWarningAt = 0

function _ensureFlushTimer() {
	if (_flushTimer) return
	_flushTimer = setInterval(() => {
		return _flushNoteCache().catch(error => {
			console.warn('[notes] position flush failed; retrying', { code: error?.code, name: error?.name })
		})
	}, _FLUSH_INTERVAL_MS)
	if (_flushTimer.unref) _flushTimer.unref()
}

async function _flushNoteCache(entries = _noteCache, client) {
	const now = Date.now()
	const dirtyEntries = []
	for (const [id, entry] of entries) {
		if (entry.dirty && !entry.flushPromise) dirtyEntries.push([id, entry])
		else if (!entry.dirty && !entry.flushPromise && now - entry.lastTouch > _CACHE_TTL_MS) _noteCache.delete(id)
	}
	if (_noteCache.size === 0 && _flushTimer) {
		clearInterval(_flushTimer)
		_flushTimer = null
	}
	if (dirtyEntries.length === 0) return

	await Promise.all(dirtyEntries.map(async ([id, entry]) => {
		const version = entry.version
		const recoveryContext = entry.ctx
		const { x, y } = entry.note
		const write = async client => {
			const fresh = await dbUpdateNote(id, { x, y }, client)
			if (_noteCache.get(id) !== entry || !fresh) return fresh
			acknowledgeNoteFlush(entry, version, fresh)
			if (entry.ctx) {
				const failures = publishFinalToEveryScope(entry.ctx, TOPICS.notes(entry.boardId), 'updated', entry.note, false)
				entry.ctx = null
				if (failures.length > 0) {
					console.warn('[notes] periodic position publication incomplete', { scopes: failures.map(failure => failure.scope) })
				}
			}
			return fresh
		}
		// Arrangement callers already hold the lock. Timer and loader flushes
		// acquire it here so recovery publishes in database mutation order.
		const flushPromise = client ? write(client) : withBoardNoteLock(entry.boardId, write)
		entry.flushPromise = flushPromise
		try {
			const fresh = await flushPromise
			// An invalidating mutation may have removed/replaced this entry while
			// the write was in flight. Never mutate a replacement cache entry.
			if (_noteCache.get(id) !== entry) return
			if (!fresh) {
				_noteCache.delete(id)
				return
			}
		} catch (err) {
			// A commit failure must not consume the generation or its recovery
			// context. Newer moves and replacement entries own their own state.
			if (_noteCache.get(id) === entry && entry.version === version) {
				entry.dirty = true
				if (!entry.ctx) entry.ctx = recoveryContext
			}
			// Keep dirty=true so the latest position is durable once PostgreSQL
			// recovers. Throttle the warning because a drag buffer ticks at 10Hz.
			if (Date.now() - _lastFlushWarningAt >= 5000) {
				_lastFlushWarningAt = Date.now()
				console.warn('[notes] buffered position flush failed; retrying', {
					code: err?.code,
					name: err?.name
				})
			}
		} finally {
			// A delete can temporarily detach and then restore this entry when
			// its DELETE fails. Clear this exact settled generation even while
			// detached so a restored dirty entry remains eligible for retry.
			if (entry.flushPromise === flushPromise) entry.flushPromise = null
		}
	}))
}

/**
 * Invalidate the in-flight drag cache for a note. Called from every
 * non-moveNote mutation so the next moveNote on this replica refetches
 * the fresh row. For batch arrangements that touch many notes at once,
 * use _invalidateAllNotesCache().
 */
function _mergeNoteCache(note) {
	const entry = _noteCache.get(note.note_id)
	if (!entry) return note
	mergeNoteMutation(entry, note)
	return entry.note
}

async function arrangementNotes(boardId, client) {
	const notes = await listNotes(boardId, client)
	const entries = new Map()
	for (const note of notes) {
		const entry = _noteCache.get(note.note_id)
		if (entry?.boardId === boardId) entries.set(note.note_id, entry)
	}
	const versions = new Map()
	if (!entries.size) return { allNotes: notes, versions }
	// Restrict this public operation to the visible notes on its own board.
	await _flushNoteCache(entries, client)
	for (const id of entries.keys()) {
		const current = _noteCache.get(id)
		if (current?.boardId === boardId) versions.set(id, current.version)
	}
	return { allNotes: await listNotes(boardId, client), versions }
}

function _reconcileBatchCache(updated, versions) {
	const effective = []
	for (const note of updated) {
		const entry = _noteCache.get(note.note_id)
		effective.push(entry
			? reconcileBatchPosition(entry, versions.get(note.note_id), note)
			: note)
	}
	if (_noteCache.size > 0) _ensureFlushTimer()
	return effective
}

/**
 * Move a note to a new position. Hot path during drag.
 *
 * - Cold (first call per noteId on this replica): SELECT + cache.
 * - Hot: cache lookup + in-memory position update + immediate broadcast.
 * - DB UPDATE happens on the periodic flusher, not per call.
 *
 * Background-class: silently dropped under pressure. The client is
 * doing optimistic display via store.mutate so a few dropped intermediate
 * frames are invisible; the next non-shed move catches up.
 */
export const moveNote = live(async (ctx, boardId, noteId, x, y) => {
	if (ctx.shed('background')) return
	const cx = validateCoord(x, 'x')
	const cy = validateCoord(y, 'y')
	const now = Date.now()

	let entry = _noteCache.get(noteId)
	// Treat cross-board cache hit as a miss. Forces verifyNoteOwnership
	// to re-run on the cold path so a poisoned cache entry can't be used
	// to publish on a board the caller shouldn't have access to.
	if (entry && entry.boardId !== boardId) entry = undefined
	if (!entry) {
		await verifyNoteOwnership(noteId, boardId)
		const fresh = await dbGetNote(noteId)
		if (!fresh) throw new LiveError('NOT_FOUND', 'Note not found')
		entry = { boardId, note: fresh, dirty: false, version: 0, flushPromise: null, lastTouch: now, ctx: null }
		_noteCache.set(noteId, entry)
		_ensureFlushTimer()
	}

	entry.ctx = ctx
	entry.note = { ...entry.note, x: cx, y: cy }
	entry.dirty = true
	entry.version++
	entry.lastTouch = now
	publishTransientToEveryScope(ctx, TOPICS.notes(boardId), 'updated', entry.note)
})

/** Persist and replay an explicit drag completion without retaining its context. */
export const finishNoteMove = live(async (ctx, boardId, noteId, x, y) => {
	const cx = validateCoord(x, 'x')
	const cy = validateCoord(y, 'y')
	await verifyNoteOwnership(noteId, boardId)
	const cached = _noteCache.get(noteId)
	const entry = cached?.boardId === boardId ? cached : null
	if (entry?.flushPromise) await Promise.resolve(entry.flushPromise).catch(() => {})

	return withBoardNoteLock(boardId, async (client) => {
		if (entry?.flushPromise) await Promise.resolve(entry.flushPromise).catch(() => {})
		const note = await dbUpdateNote(noteId, { x: cx, y: cy }, client)
		if (!note) throw new LiveError('NOT_FOUND', 'Note not found')
		if (entry && _noteCache.get(noteId) === entry) _noteCache.delete(noteId)
		const includeWriter = !entry || entry.note.x !== cx || entry.note.y !== cy
		const failures = publishFinalToEveryScope(ctx, TOPICS.notes(boardId), 'updated', note, includeWriter)
		if (failures.length > 0) {
			console.warn('[notes] final position publication incomplete', { scopes: failures.map(failure => failure.scope) })
		}
		return note
	})
})

/**
 * Edit note content, color, or other fields.
 *
 * Wrapped in live.lock per noteId: two users editing the same note
 * serialize FIFO instead of racing. maxWaitMs bounds the queue depth so
 * a stuck handler does not block other waiters indefinitely; queued
 * callers reject with LiveError('LOCK_TIMEOUT', ...) after 5s.
 */
export const editNote = live.lock(
	{ key: (ctx, _boardId, noteId) => `note:${noteId}`, maxWaitMs: 5000 },
	async (ctx, boardId, noteId, fields) => {
		await verifyNoteOwnership(noteId, boardId)
		const clean = validateNoteFields(fields)
		if (Object.keys(clean).length === 0) throw new LiveError('VALIDATION', 'No valid fields to update')
		const merged = await withBoardNoteLock(boardId, async (client) => {
			const note = await writeBoardData(() => dbUpdateNote(noteId, clean, client))
			if (!note) throw new LiveError('NOT_FOUND', 'Note not found')
			const current = _mergeNoteCache(note)
			publishToEveryScope(ctx, TOPICS.notes(boardId), 'updated', current)
			return current
		})
		if (clean.content !== undefined) {
			publishToEveryScope(ctx, TOPICS.activity(boardId), 'created', activityEvent(ctx, 'edited a note'))
		}
		if (clean.color) {
			publishToEveryScope(ctx, TOPICS.activity(boardId), 'created', activityEvent(ctx, 'recolored a note'))
		}
		touch(ctx, boardId)
		return merged
	}
)

/**
 * Bring a note to the front (increase its z-index). Click-frequency
 * operation; no need for an in-handler rate gate (rate-limiter on the
 * RPC layer handles abuse; human click cadence is fine on raw DB).
 *
 * Background-class: z-order tweaks are nice-to-have. Silently dropped
 * under pressure; the user can click again when the system recovers.
 */
export const focusNote = live(async (ctx, boardId, noteId, zIndexInput) => {
	if (ctx.shed('background')) return
	await verifyNoteOwnership(noteId, boardId)
	const zIndex = validateZIndex(zIndexInput)
	return withBoardNoteLock(boardId, async (client) => {
		const note = await dbUpdateNote(noteId, { z_index: zIndex }, client)
		if (!note) throw new LiveError('NOT_FOUND', 'Note not found')
		const merged = _mergeNoteCache(note)
		publishToEveryScope(ctx, TOPICS.notes(boardId), 'updated', merged)
		return merged
	})
})

// Grandfathered boards can have stored notes beyond their visible prefix.
// The store computes any replacement at the same commit as delete/restore.
function publishNoteWindow(ctx, boardId, result, event, data) {
	const topic = TOPICS.notes(boardId)
	const changes = result[BOARD_WINDOW_EVENTS]
	if (!changes) {
		publishToEveryScope(ctx, topic, event, data)
		return
	}
	for (const change of changes) {
		if (change.event === 'refreshed') publishToEveryScope(ctx, topic, 'refreshed', change.notes)
		else if (change.event === 'created') publishToEveryScope(ctx, topic, 'created', change.note)
		else publishToEveryScope(ctx, topic, 'deleted', { note_id: change.note_id })
	}
}

export const deleteNote = live(async (ctx, boardId, noteId) => {
	await verifyNoteOwnership(noteId, boardId)
	const detached = _noteCache.get(noteId)
	_noteCache.delete(noteId)
	let receipt
	try {
		// Finish this replica's earlier write before saving the deletion snapshot.
		// Keep the latest drag position even when its timer has not flushed yet.
		if (detached?.flushPromise) await Promise.resolve(detached.flushPromise).catch(() => {})
		if (detached?.dirty) await dbUpdateNote(noteId, { x: detached.note.x, y: detached.note.y })
		receipt = await withBoardNoteLock(boardId, async (client) => {
			const result = await writeBoardData(() => deleteNoteWithUndo(boardId, noteId, ctx.user.id, client))
			if (!result) throw new LiveError('NOT_FOUND', 'Note not found')
			publishNoteWindow(ctx, boardId, result, 'deleted', { note_id: noteId })
			return result
		})
	} catch (error) {
		// Preserve a buffered position if the delete itself did not commit.
		if (detached && !_noteCache.has(noteId)) {
			_noteCache.set(noteId, detached)
			_ensureFlushTimer()
		}
		throw error
	}
	publishToEveryScope(ctx, TOPICS.activity(boardId), 'created', activityEvent(ctx, 'removed a note'))
	touch(ctx, boardId)
	return receipt
})

export const pendingNoteDeletions = live(async (ctx, boardId) => {
	validateBoardId(boardId)
	return listNoteDeletions(boardId, ctx.user.id)
})

export const undoNoteDeletion = live(async (ctx, boardId, token) => {
	validateBoardId(boardId)
	validateNoteId(token)
	const note = await withBoardNoteLock(boardId, async (client) => {
		const restored = await writeBoardData(() => restoreDeletedNote(boardId, token, ctx.user.id, client))
		if (!restored) throw new LiveError('CONFLICT', 'Undo expired, was already used, or the note already exists')
		_noteCache.delete(restored.note_id)
		publishNoteWindow(ctx, boardId, restored, 'created', restored)
		return restored
	})
	publishToEveryScope(ctx, TOPICS.activity(boardId), 'created', activityEvent(ctx, 'restored a deleted note'))
	touch(ctx, boardId)
	return note
})

// Expired receipts cannot be used between cleanup ticks.
export const purgeNoteDeletions = live.cron('* * * * *', 'board-note-undo-cleanup', async () => {
	await pruneNoteDeletions()
})

// --- Batch arrangement actions ---
// All of these read all notes, compute new positions, then write
// everything back in a single SQL query using batchUpdateNotes().

/**
 * Pack the public arrangement into a wire batch. The explicit tenant
 * publishers route the same notes and activity to the two tenant scopes.
 */
function publishArrangement(ctx, messages) {
	ctx.platform.publishBatched(messages)
	for (const tenantId of DEMO_TENANTS) {
		if (tenantId === ctx.tenantId) ctx.batch(messages)
		else {
			const { publish } = ctx.tenant(tenantId)
			for (const { topic, event, data } of messages) publish(topic, event, data)
		}
	}
}

/** Sort notes by position (top-left to bottom-right) and reset z-order. */
export const tidyNotes = live((ctx, boardId) => withBoardNoteLock(boardId, async (client) => {
	validateBoardId(boardId)
	const { allNotes, versions } = await arrangementNotes(boardId, client)
	if (allNotes.length === 0) return []

	const sorted = [...allNotes].sort((a, b) => (a.x + a.y) - (b.x + b.y))
	const updates = sorted.map((note, i) => ({
		note_id: note.note_id, x: note.x, y: note.y, z_index: i
	}))

	const persisted = await dbBatchUpdateNotes(updates, client)
	const updated = _reconcileBatchCache(persisted, versions)
	publishArrangement(ctx, [
		...updated.map(note => ({ topic: TOPICS.notes(boardId), event: 'updated', data: note })),
		{ topic: TOPICS.activity(boardId), event: 'created', data: activityEvent(ctx, 'tidied the board') }
	])
	touch(ctx, boardId)
	return updated
}))

/** Group notes by color into cascading columns. */
export const rearrangeNotes = live((ctx, boardId) => withBoardNoteLock(boardId, async (client) => {
	validateBoardId(boardId)
	const { allNotes, versions } = await arrangementNotes(boardId, client)
	if (allNotes.length === 0) return []

	// Group by color
	const groups = new Map()
	for (const note of allNotes) {
		if (!groups.has(note.color)) groups.set(note.color, [])
		groups.get(note.color).push(note)
	}

	const persisted = await dbBatchUpdateNotes(cascadeColumns(groups.values()), client)
	const updated = _reconcileBatchCache(persisted, versions)
	publishArrangement(ctx, [
		...updated.map(note => ({ topic: TOPICS.notes(boardId), event: 'updated', data: note })),
		{ topic: TOPICS.activity(boardId), event: 'created', data: activityEvent(ctx, 'rearranged the board') }
	])
	touch(ctx, boardId)
	return updated
}))

/** Shuffle the notes into separate cells so one card cannot hide another. */
export const shuffleNotes = live((ctx, boardId) => withBoardNoteLock(boardId, async (client) => {
	validateBoardId(boardId)
	const { allNotes, versions } = await arrangementNotes(boardId, client)
	if (allNotes.length === 0) return []

	const persisted = await dbBatchUpdateNotes(shuffleGrid(allNotes), client)
	const updated = _reconcileBatchCache(persisted, versions)
	publishArrangement(ctx, [
		...updated.map(note => ({ topic: TOPICS.notes(boardId), event: 'updated', data: note })),
		{ topic: TOPICS.activity(boardId), event: 'created', data: activityEvent(ctx, 'shuffled the board') }
	])
	touch(ctx, boardId)
	return updated
}))

/** Group notes by their creator into cascading columns. */
export const groupByAuthor = live((ctx, boardId) => withBoardNoteLock(boardId, async (client) => {
	validateBoardId(boardId)
	const { allNotes, versions } = await arrangementNotes(boardId, client)
	if (allNotes.length === 0) return []

	const groups = new Map()
	for (const note of allNotes) {
		const author = note.creator_name || 'Unknown'
		if (!groups.has(author)) groups.set(author, [])
		groups.get(author).push(note)
	}

	const persisted = await dbBatchUpdateNotes(cascadeColumns(groups.values()), client)
	const updated = _reconcileBatchCache(persisted, versions)
	publishArrangement(ctx, [
		...updated.map(note => ({ topic: TOPICS.notes(boardId), event: 'updated', data: note })),
		{ topic: TOPICS.activity(boardId), event: 'created', data: activityEvent(ctx, 'grouped notes by author') }
	])
	touch(ctx, boardId)
	return updated
}))

// --- Live stream ---

/**
 * Reactive stream of notes for a given board.
 *
 * The topic is dynamic: each board has its own topic (board:{id}:notes).
 * merge: 'crud' means created/updated/deleted events are automatically
 * applied to the client's local array, keyed by note_id.
 *
 * The optional second argument changes only the client stream identity on
 * reconnect. Its fresh loader first flushes this replica's buffered positions,
 * since transient live frames intentionally have no replay sequence.
 *
 * When any user on the same board creates, edits, moves, or deletes
 * a note, every other user's notes array updates instantly.
 */
export const notes = live.stream((ctx, boardId, _resume = 0) => TOPICS.notes(boardId), async (ctx, boardId, _resume = 0) => {
	const entries = new Map()
	for (const [id, entry] of _noteCache) if (entry.boardId === boardId) entries.set(id, entry)
	await _flushNoteCache(entries)
	return listNotes(boardId)
}, { merge: 'crud', key: 'note_id', replay: true })
