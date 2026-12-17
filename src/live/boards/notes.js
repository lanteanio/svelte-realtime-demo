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
 * Durable mutations publish events to the board's notes topic. High-frequency
 * drag deltas publish compact `{ note_id, x, y }` frames on the volatile
 * noteMoves topic without writing to Redis replay buffers.
 *
 * The arrangement actions (tidy, rearrange, shuffle, groupByAuthor)
 * update all notes in a single batch SQL query instead of one-by-one,
 * turning N+1 queries into 2 queries (1 read + 1 batch write), and emit
 * one compact position patch on the same ordered stream as individual edits.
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
import { boardStreamArgs, validateBoardId, validateNoteId, validateNoteContent, validateCoord, validateNoteColor, validateNoteFields, validateZIndex } from '$lib/server/validate'
import { TOPICS } from '$lib/server/topics'
import { publishNoteRow, publishToEveryScope, publishTransientToEveryScope } from '$lib/server/tenants'
import { acknowledgeNoteFlush, mergeNoteMutation, reconcileBatchPosition } from '$lib/server/note-buffer'
import { boardNoteSnapshots } from '$lib/server/note-snapshot-cache'
import { cascadeColumns, shuffleGrid } from '$lib/server/board-layout'
import { activityEvent } from '$lib/server/board-activity'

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
 * Verify that a note exists and belongs to the specified board, returning the
 * fetched row so cold callers do not issue a second SELECT.
 */
async function verifyNoteOwnership(noteId, boardId) {
	validateNoteId(noteId)
	validateBoardId(boardId)
	const existing = await dbGetNote(noteId)
	if (!existing) throw new LiveError('NOT_FOUND', 'Note not found')
	if (existing.board_id !== boardId) throw new LiveError('FORBIDDEN', 'Note does not belong to this board')
	return existing
}

/**
 * Resolve the error for a board-scoped UPDATE or DELETE that matched zero rows.
 * Happy-path writes never run this SELECT; only missing or cross-board calls do.
 */
async function missingNoteError(noteId, boardId, client) {
	const existing = await dbGetNote(noteId, client)
	if (existing && existing.board_id !== boardId) {
		return new LiveError('FORBIDDEN', 'Note does not belong to this board')
	}
	return new LiveError('NOT_FOUND', 'Note not found')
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
	const input = {
		boardId,
		content: validateNoteContent(content ?? ''),
		x: validateCoord(x ?? 200, 'x'),
		y: validateCoord(y ?? 200, 'y'),
		color: validateNoteColor(color ?? '#fef08a'),
		creatorName: ctx.user.name,
		...boardOwnerBinding(ctx)
	}
	const note = await writeBoardData(() => withBoardNoteLock(boardId, async (client, afterCommit) => {
		// The memory queue may have waited for an earlier publication.
		// PostgreSQL performs this check under the owner lock instead.
		if (client === null) await input.verifyActive()
		const created = await dbCreateNote(input, client)
		afterCommit(() => {
			_clearMissingNote(boardId, created.note_id)
			boardNoteSnapshots.invalidate(boardId)
			return publishNoteRow(ctx, TOPICS.notes(boardId), 'created', created)
		})
		return created
	}))
	publishToEveryScope(ctx, TOPICS.activity(boardId), 'created', activityEvent(ctx, 'added a note'))
	touch(ctx, boardId)
	return note
})

/**
 * In-flight drag buffer + DB-write batcher, indexed by boardId.
 *
 * moveNote can fire at the client's display-refresh rate (60-120Hz) per
 * active drag. Keeping the latest position in memory per board, broadcasting
 * minimal `{ note_id, x, y }` deltas on the volatile noteMoves topic without
 * replay capture, and flushing the latest x/y to postgres on a 100ms timer
 * collapses 120Hz client drags into ~10 UPDATEs/sec per active note.
 *
 * Each locked periodic flush and pointer completion replays the committed full
 * row into every scope (including the writer's scope) for reconnect
 * recovery and durable client synchronization.
 */
const _noteCache = new Map() // boardId -> Map<noteId, { boardId, note, dirty, version, flushPromise, lastTouch, ctx }>
const _inFlightCold = new Map() // `${boardId}:${noteId}` -> Set<{ cancelled: boolean }>
const _missingNotes = new Map() // `${boardId}:${noteId}` -> { code: string, expiresAt: number }
const _lastMoveBySocket = new WeakMap() // ws -> last moveNote timestamp ms
const _FLUSH_INTERVAL_MS = 100
const _CACHE_TTL_MS = 10_000
const _MISSING_NOTE_TTL_MS = 10_000
const _MISSING_NOTE_MAX = 2048
const _COLD_MOVE_MAX = 64
const _MOVE_THROTTLE_MS = 8
let _flushTimer = null
let _lastFlushWarningAt = 0

function _getMissingNote(boardId, noteId, now) {
	const key = _coldMoveKey(boardId, noteId)
	const entry = _missingNotes.get(key)
	if (!entry) return null
	if (entry.expiresAt <= now) {
		_missingNotes.delete(key)
		return null
	}
	return entry.code
}

function _recordMissingNote(boardId, noteId, code, now) {
	const key = _coldMoveKey(boardId, noteId)
	if (_missingNotes.has(key)) _missingNotes.delete(key)
	else if (_missingNotes.size >= _MISSING_NOTE_MAX) {
		const oldest = _missingNotes.keys().next().value
		if (oldest !== undefined) _missingNotes.delete(oldest)
	}
	_missingNotes.set(key, { code, expiresAt: now + _MISSING_NOTE_TTL_MS })
}

function _clearMissingNote(boardId, noteId) {
	_missingNotes.delete(_coldMoveKey(boardId, noteId))
}

function _getCachedNote(boardId, noteId) {
	return _noteCache.get(boardId)?.get(noteId)
}

function _setCachedNote(boardId, noteId, entry) {
	let boardEntries = _noteCache.get(boardId)
	if (!boardEntries) {
		boardEntries = new Map()
		_noteCache.set(boardId, boardEntries)
	}
	boardEntries.set(noteId, entry)
}

function _deleteCachedNote(boardId, noteId) {
	const boardEntries = _noteCache.get(boardId)
	if (!boardEntries) return
	boardEntries.delete(noteId)
	if (boardEntries.size === 0) _noteCache.delete(boardId)
}

function _coldMoveKey(boardId, noteId) {
	return `${boardId}:${noteId}`
}

function _trackColdMove(boardId, noteId) {
	const key = _coldMoveKey(boardId, noteId)
	const token = { cancelled: false }
	let tokens = _inFlightCold.get(key)
	if (!tokens) {
		tokens = new Set()
		_inFlightCold.set(key, tokens)
	}
	tokens.add(token)
	return token
}

function _untrackColdMove(boardId, noteId, token) {
	const key = _coldMoveKey(boardId, noteId)
	const tokens = _inFlightCold.get(key)
	if (!tokens) return
	tokens.delete(token)
	if (tokens.size === 0) _inFlightCold.delete(key)
}

function _cancelColdMoves(boardId, noteId) {
	const tokens = _inFlightCold.get(_coldMoveKey(boardId, noteId))
	if (!tokens) return
	for (const token of tokens) token.cancelled = true
}

/**
 * Copy the rows whose positions are still waiting in this replica's drag
 * buffer. Only dirty entries apply: a clean one can be older than a move a
 * peer has committed since. The buffer never adds a row, so a note deleted
 * during its drag stays deleted and a newer note arrives on the stream.
 */
function _withBufferedPositions(boardId, rows) {
	const entries = _noteCache.get(boardId)
	if (!entries) return rows
	let pending = 0
	for (const entry of entries.values()) if (entry.dirty) pending++
	let result = rows
	for (let i = 0; pending > 0 && i < rows.length; i++) {
		const row = rows[i]
		const entry = entries.get(row.note_id)
		if (!entry?.dirty) continue
		pending--
		const { x, y } = entry.note
		if (row.x === x && row.y === y) continue
		// Every joiner shares the snapshot array and its rows.
		if (result === rows) result = rows.slice()
		result[i] = { ...row, x, y }
	}
	return result
}

function _ensureFlushTimer() {
	if (_flushTimer) return
	_flushTimer = setInterval(() => {
		return _flushNoteCache().catch(error => {
			console.warn('[notes] position flush failed; retrying', { code: error?.code, name: error?.name })
		})
	}, _FLUSH_INTERVAL_MS)
	if (_flushTimer.unref) _flushTimer.unref()
}

async function _flushNoteCache() {
	const now = Date.now()
	const dirtyEntries = []

	for (const [boardId, entries] of _noteCache) {
		for (const [id, entry] of entries) {
			if (entry.dirty && !entry.flushPromise) dirtyEntries.push([boardId, id, entry])
			else if (!entry.dirty && !entry.flushPromise && now - entry.lastTouch > _CACHE_TTL_MS) {
				entries.delete(id)
			}
		}
		if (entries.size === 0) _noteCache.delete(boardId)
	}
	if (_noteCache.size === 0 && _flushTimer) {
		clearInterval(_flushTimer)
		_flushTimer = null
	}

	if (dirtyEntries.length === 0) return

	await Promise.all(
		dirtyEntries.map(async ([boardId, id, entry]) => {
			const version = entry.version
			const recoveryContext = entry.ctx
			const { x, y } = entry.note
			const write = async (txClient, defer) => {
				if (_getCachedNote(boardId, id) !== entry || entry.version !== version) return entry.note
				const fresh = await dbUpdateNote(id, { x, y }, txClient, boardId)
				if (!fresh) return fresh
				defer(() => {
					if (_getCachedNote(boardId, id) !== entry) return
					acknowledgeNoteFlush(entry, version, fresh)
					boardNoteSnapshots.invalidate(boardId)
					if (entry.ctx) {
						const publisher = entry.ctx
						if (!entry.dirty) entry.ctx = null
						return publishNoteRow(publisher, TOPICS.notes(boardId), 'updated', entry.note)
					}
				})
				return fresh
			}
			const flushPromise = withBoardNoteLock(boardId, write)
			entry.flushPromise = flushPromise
			try {
				const fresh = await flushPromise
				// An invalidating mutation may have removed/replaced this entry while
				// the write was in flight. Never mutate a replacement cache entry.
				if (_getCachedNote(boardId, id) !== entry) return
				if (!fresh) {
					_deleteCachedNote(boardId, id)
					return
				}
			} catch (err) {
				// A commit failure must not consume the generation or its recovery
				// context. Newer moves and replacement entries own their own state.
				if (_getCachedNote(boardId, id) === entry && entry.version === version) {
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
		})
	)
}

/**
 * Merge a non-position DB mutation into the board's drag cache without losing
 * newer buffered drag coordinates.
 */
function _mergeNoteCache(boardId, note) {
	const entry = _getCachedNote(boardId, note.note_id)
	if (!entry) return note
	mergeNoteMutation(entry, note)
	return entry.note
}

/**
 * Move a note to a new position. Hot path during drag.
 *
 * Marked `live.volatile`: clients invoke `moveNote.fireAndForget(...)` with no
 * RPC id, pending promise entry, timeout timer, or server ack frame.
 *
 * - Cold (first call per noteId on this replica): single SELECT + cache.
 * - Hot: O(1) board-indexed cache lookup + minimal `{ note_id, x, y }` delta
 *   published unsequenced to active scopes on `noteMoves`.
 * - DB UPDATE happens on the 100ms periodic flusher, not per call. The
 *   flush also ends the board's join snapshot; a frame leaves it in place.
 */
export const moveNote = live.volatile(async (ctx, boardId, noteId, x, y) => {
	if (ctx.shed('background')) return
	validateBoardId(boardId)
	validateNoteId(noteId)
	const cx = validateCoord(x, 'x')
	const cy = validateCoord(y, 'y')
	const now = Date.now()

	// Per-socket 8ms throttle (~125 Hz) prevents volatile drag floods from
	// saturating Redis pub/sub while staying transparent at 60-120 Hz.
	if (ctx.ws) {
		const prev = _lastMoveBySocket.get(ctx.ws) ?? 0
		if (now - prev < _MOVE_THROTTLE_MS) return
		_lastMoveBySocket.set(ctx.ws, now)
	}

	let entry = _getCachedNote(boardId, noteId)
	if (!entry) {
		const cachedMiss = _getMissingNote(boardId, noteId, now)
		if (cachedMiss) return
		if (_inFlightCold.size >= _COLD_MOVE_MAX) return
		const token = _trackColdMove(boardId, noteId)
		let fresh
		try {
			fresh = await verifyNoteOwnership(noteId, boardId)
		} catch (error) {
			if (error instanceof LiveError && (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN')) {
				_recordMissingNote(boardId, noteId, error.code, Date.now())
			}
			throw error
		} finally {
			_untrackColdMove(boardId, noteId, token)
		}
		if (token.cancelled) return
		entry = _getCachedNote(boardId, noteId)
		if (!entry) {
			entry = { boardId, note: fresh, dirty: false, version: 0, flushPromise: null, lastTouch: now, ctx: null }
			_setCachedNote(boardId, noteId, entry)
			_ensureFlushTimer()
		}
	}

	entry.ctx = ctx
	entry.note = { ...entry.note, x: cx, y: cy }
	entry.dirty = true
	entry.version++
	entry.lastTouch = now
	publishTransientToEveryScope(ctx, TOPICS.noteMoves(boardId), 'set', { note_id: noteId, x: cx, y: cy })
})

/** Persist and replay an explicit drag completion without retaining its context. */
export const finishNoteMove = live(async (ctx, boardId, noteId, x, y) => {
	validateNoteId(noteId)
	validateBoardId(boardId)
	const cx = validateCoord(x, 'x')
	const cy = validateCoord(y, 'y')
	_cancelColdMoves(boardId, noteId)
	const entry = _getCachedNote(boardId, noteId)
	if (entry?.flushPromise) await Promise.resolve(entry.flushPromise).catch(() => {})

	return withBoardNoteLock(boardId, async (client, afterCommit) => {
		const note = await dbUpdateNote(noteId, { x: cx, y: cy }, client, boardId)
		if (!note) throw await missingNoteError(noteId, boardId, client)
		afterCommit(() => {
			_cancelColdMoves(boardId, noteId)
			const current = _getCachedNote(boardId, noteId)
			if (current && (!entry || current === entry)) _deleteCachedNote(boardId, noteId)
			boardNoteSnapshots.invalidate(boardId)
			return publishNoteRow(ctx, TOPICS.notes(boardId), 'updated', note)
		})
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
		validateNoteId(noteId)
		validateBoardId(boardId)
		const clean = validateNoteFields(fields)
		if (Object.keys(clean).length === 0) throw new LiveError('VALIDATION', 'No valid fields to update')
		const merged = await withBoardNoteLock(boardId, async (client, afterCommit) => {
			const note = await writeBoardData(() => dbUpdateNote(noteId, clean, client, boardId))
			if (!note) throw await missingNoteError(noteId, boardId, client)
			afterCommit(() => {
				boardNoteSnapshots.invalidate(boardId)
				Object.assign(note, _mergeNoteCache(boardId, note))
				return publishNoteRow(ctx, TOPICS.notes(boardId), 'updated', note)
			})
			return note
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
	validateNoteId(noteId)
	validateBoardId(boardId)
	const zIndex = validateZIndex(zIndexInput)
	return withBoardNoteLock(boardId, async (client, afterCommit) => {
		const note = await dbUpdateNote(noteId, { z_index: zIndex }, client, boardId)
		if (!note) throw await missingNoteError(noteId, boardId, client)
		afterCommit(() => {
			boardNoteSnapshots.invalidate(boardId)
			Object.assign(note, _mergeNoteCache(boardId, note))
			return publishNoteRow(ctx, TOPICS.notes(boardId), 'updated', note)
		})
		return note
	})
})

// Grandfathered boards can have stored notes beyond their visible prefix.
// The store computes any replacement at the same commit as delete/restore.
async function publishNoteWindow(ctx, boardId, result, event, data) {
	const topic = TOPICS.notes(boardId)
	const changes = result[BOARD_WINDOW_EVENTS]
	if (!changes) return publishNoteRow(ctx, topic, event, data)
	for (const change of changes) {
		if (change.event === 'refreshed') {
			// A historic middle restore must preserve hydration order, including
			// when its window is too large for a single replay entry. Replace
			// the prefix and append the tail in order while holding the lock.
			let end = 0
			let bytes = 2
			for (const note of change.notes) {
				bytes += Buffer.byteLength(JSON.stringify(note)) + 1
				if (bytes > 64 * 1024) break
				end++
			}
			await publishNoteRow(ctx, topic, 'refreshed', change.notes.slice(0, end))
			for (const note of change.notes.slice(end)) await publishNoteRow(ctx, topic, 'created', note)
		} else if (change.event === 'created') await publishNoteRow(ctx, topic, 'created', change.note)
		else await publishNoteRow(ctx, topic, 'deleted', { note_id: change.note_id })
	}
}

export const deleteNote = live(async (ctx, boardId, noteId) => {
	validateNoteId(noteId)
	validateBoardId(boardId)
	_cancelColdMoves(boardId, noteId)
	const detached = _getCachedNote(boardId, noteId)
	if (detached) _deleteCachedNote(boardId, noteId)
	let receipt
	try {
		// Finish this replica's earlier write before saving the deletion snapshot.
		// Keep the latest drag position even when its timer has not flushed yet.
		if (detached?.flushPromise) await Promise.resolve(detached.flushPromise).catch(() => {})
		receipt = await withBoardNoteLock(boardId, async (client, afterCommit) => {
			if (detached?.dirty) await dbUpdateNote(noteId, { x: detached.note.x, y: detached.note.y }, client, boardId)
			const result = await writeBoardData(() => deleteNoteWithUndo(boardId, noteId, ctx.user.id, client))
			if (!result) throw await missingNoteError(noteId, boardId, client)
			afterCommit(() => {
				_cancelColdMoves(boardId, noteId)
				_deleteCachedNote(boardId, noteId)
				boardNoteSnapshots.invalidate(boardId)
				return publishNoteWindow(ctx, boardId, result, 'deleted', { note_id: noteId })
			})
			return result
		})
	} catch (error) {
		// Preserve a buffered position if the delete failed for a transient reason.
		if (detached && error?.code !== 'NOT_FOUND' && error?.code !== 'FORBIDDEN' && !_getCachedNote(boardId, noteId)) {
			_setCachedNote(boardId, noteId, detached)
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
	const note = await withBoardNoteLock(boardId, async (client, afterCommit) => {
		const restored = await writeBoardData(() => restoreDeletedNote(boardId, token, ctx.user.id, client))
		if (!restored) throw new LiveError('CONFLICT', 'Undo expired, was already used, or the note already exists')
		afterCommit(() => {
			_deleteCachedNote(boardId, restored.note_id)
			_clearMissingNote(boardId, restored.note_id)
			boardNoteSnapshots.invalidate(boardId)
			return publishNoteWindow(ctx, boardId, restored, 'created', restored)
		})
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

// Include pending drags in the layout's SQL write. Flushing separately
// would write and replay up to one extra full row per visible note.
function arrangementNotes(boardId, notes, versions) {
	const entries = _noteCache.get(boardId)
	if (!entries) return notes
	return notes.map(note => {
		const entry = entries.get(note.note_id)
		if (!entry) return note
		versions.set(note.note_id, { entry, version: entry.version, dirty: entry.dirty })
		return entry.dirty ? { ...note, x: entry.note.x, y: entry.note.y } : note
	})
}

async function arrange(ctx, boardId, activityLabel, layout) {
	validateBoardId(boardId)
	const reply = []
	await withBoardNoteLock(boardId, async (client, afterCommit) => {
		const notes = await listNotes(boardId, client)
		if (!notes.length) return
		const versions = new Map()
		const input = arrangementNotes(boardId, notes, versions)
		const persisted = await dbBatchUpdateNotes(layout(input), client)
		afterCommit(async () => {
			boardNoteSnapshots.invalidate(boardId)
			// UPDATE RETURNING can reorder the rows. Follow the loader order
			// for both the patch and the caller's full list of positions.
			const byId = new Map(persisted.map(note => [note.note_id, note]))
			const positions = []
			for (const before of notes) {
				const id = before.note_id
				let note = byId.get(id)
				if (!note) continue
				const entry = _getCachedNote(boardId, id)
				const start = versions.get(id)
				if (entry) {
					const version = start?.entry === entry ? start.version : undefined
					note = reconcileBatchPosition(entry, version, note)
					if (!entry.dirty) entry.ctx = null
				}
				const { x, y, z_index } = note
				reply.push({ note_id: id, x, y, z_index })
				// Settle a pending drag even if the layout put the note back
				// where it was before the drag began.
				if (start?.dirty || before.x !== x || before.y !== y || before.z_index !== z_index) {
					positions.push([id, x, y, z_index])
				}
			}
			// At most 384 UUIDs and three bounded integers per note, under
			// 24 KiB regardless of the size or encoding of the note text.
			if (positions.length) await publishNoteRow(ctx, TOPICS.notes(boardId), 'arranged', { positions })
			publishToEveryScope(ctx, TOPICS.activity(boardId), 'created', activityEvent(ctx, activityLabel))
			touch(ctx, boardId)
		})
	})
	return reply
}

/** Sort notes by position (top-left to bottom-right) and reset z-order. */
export const tidyNotes = live((ctx, boardId) => arrange(ctx, boardId, 'tidied the board', allNotes => {
	const sorted = [...allNotes].sort((a, b) => (a.x + a.y) - (b.x + b.y))
	return sorted.map((note, i) => ({
		note_id: note.note_id, x: note.x, y: note.y, z_index: i
	}))
}))

/** Group notes by color into cascading columns. */
export const rearrangeNotes = live((ctx, boardId) => arrange(ctx, boardId, 'rearranged the board', allNotes => {
	// Group by color
	const groups = new Map()
	for (const note of allNotes) {
		if (!groups.has(note.color)) groups.set(note.color, [])
		groups.get(note.color).push(note)
	}

	return cascadeColumns(groups.values())
}))

/** Shuffle the notes into separate cells so one card cannot hide another. */
export const shuffleNotes = live((ctx, boardId) => arrange(ctx, boardId, 'shuffled the board', shuffleGrid))

/** Group notes by their creator into cascading columns. */
export const groupByAuthor = live((ctx, boardId) => arrange(ctx, boardId, 'grouped notes by author', allNotes => {
	const groups = new Map()
	for (const note of allNotes) {
		const author = note.creator_name || 'Unknown'
		if (!groups.has(author)) groups.set(author, [])
		groups.get(author).push(note)
	}

	return cascadeColumns(groups.values())
}))

// --- Live streams ---

/**
 * Volatile stream of live drag coordinates (`{ note_id, x, y }`).
 *
 * Unsequenced and best-effort: no database query on subscribe and no Redis
 * replay writes during 60-120Hz drags. Authoritative positions arrive on the
 * `notes` stream at periodic flush / drop / reconnect.
 */
export const noteMoves = live.stream(
	(_ctx, boardId) => TOPICS.noteMoves(validateBoardId(boardId)),
	() => null,
	{ merge: 'set', volatile: true }
)

/**
 * Reactive stream of notes for a given board.
 *
 * The topic is dynamic: each board has its own topic (board:{id}:notes).
 * Keep row changes and arrangements in delivery order, including when a
 * resume sends both in one reply. The board folds each delivery back into
 * the visible rows. Leave room for a full board and a burst of live events.
 *
 * Concurrent joins coalesce through single-flight and a short-TTL snapshot
 * invalidated on every committed local or peer note change. Drag frames
 * leave it in place: the snapshot supplies the rows and this replica's drag
 * buffer, indexed per board, supplies the positions it has not saved yet.
 */
export const notes = live.stream(
	(_ctx, boardId, _resume = 0) => TOPICS.notes(boardId),
	async (_ctx, boardId, _resume = 0) => {
		validateBoardId(boardId)
		const rows = await boardNoteSnapshots.load(boardId, () => listNotes(boardId))
		return _withBufferedPositions(boardId, rows)
	},
	{ args: boardStreamArgs, merge: 'latest', max: 2048, replay: true }
)
