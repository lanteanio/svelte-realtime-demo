/**
 * Database abstraction layer.
 *
 * Two implementations live in this file:
 * 1. PostgreSQL (production) - used when DATABASE_URL is set
 * 2. In-memory Map (development) - used when DATABASE_URL is not set
 *
 * Both expose the same function signatures. At the bottom of the file,
 * we export the right implementation based on the environment.
 *
 * Why two implementations? So you can run `npm run dev` without
 * installing Postgres. The in-memory store is ephemeral (data is lost
 * on restart). It enforces board ownership quotas on that one process.
 * All replicas of a shared deployment use the same PostgreSQL database.
 */

import pg from 'pg'
import * as env from '$app/env/private'
import { runWithAdvisoryLock } from '$lib/server/advisory-lock'
import { boundedIntEnv } from '$lib/server/env-int'
import { assertNoteCoords } from '$lib/server/note-bounds'
import { BOARD_LIMITS, BOARD_WINDOW_EVENTS, BOARD_COMPACTION_BATCH, PROTECTED_NOTE_AGE_MS, DETACHED_BOARD_OWNER, createMemoryBoardCapacity } from './board-capacity.js'
import { postgresNoteUndo, memoryNoteUndo } from '$lib/server/note-undo'

const DEFAULT_POOL_MAX = 10
const DEFAULT_CONNECT_TIMEOUT_MS = 2000

/**
 * The process-wide PostgreSQL pool. Every database-backed subsystem wraps
 * this same pool so one worker has one explicit connection budget.
 */
export const databasePool = env.DATABASE_URL
	? new pg.Pool({
			connectionString: env.DATABASE_URL,
			max: boundedIntEnv(env.DATABASE_POOL_MAX, { min: 1, fallback: DEFAULT_POOL_MAX }),
			// A readiness probe must not sit forever in Pool.connect() while the
			// database host is unreachable. Individual query budgets are supplied
			// by the callers that need a tighter bound.
			connectionTimeoutMillis: boundedIntEnv(env.DATABASE_CONNECT_TIMEOUT_MS, { min: 100, max: 30_000, fallback: DEFAULT_CONNECT_TIMEOUT_MS })
		})
	: null

if (databasePool) {
	// pg emits idle-client failures on the Pool itself. Without a listener,
	// an ordinary database restart becomes an uncaught EventEmitter error and
	// terminates the Node process. Active queries still reject their callers;
	// this listener only makes idle failures observable and recoverable.
	databasePool.on('error', (err) => {
		console.error('[postgres] idle client error', {
			name: err?.name,
			code: err?.code,
			severity: err?.severity,
			routine: err?.routine
		})
	})
}

let closePromise = null

/** Close the shared pool exactly once during graceful worker shutdown. */
export function closeDatabase() {
	if (!databasePool) return Promise.resolve()
	closePromise ??= databasePool.end()
	return closePromise
}

// The adapter emits this only after HTTP/WebSocket drain. Closing from the
// earlier hooks.ws shutdown hook would reject requests still finishing during
// a graceful deploy.
if (databasePool) {
	process.once('sveltekit:shutdown', () => {
		closeDatabase().catch((error) => {
			console.error('[postgres] pool shutdown failed', {
				name: error?.name,
				code: error?.code
			})
		})
	})
}

const pool = databasePool

// ============================================================
// PostgreSQL implementation
// ============================================================

/** Run a parameterized query and return the rows. */
async function sql(query, params = [], queryable = pool) {
	const { rows } = await queryable.query(query, params)
	return rows
}

async function boardTransaction(write) {
	const client = await pool.connect()
	try {
		await client.query('BEGIN')
		const result = await write(client)
		await client.query('COMMIT')
		return result
	} catch (error) {
		await client.query('ROLLBACK')
		throw error
	} finally { client.release() }
}

// Advisory-lock namespace serializing per-owner board/note quota writes with
// Forget me detachment without colliding with other pg_advisory_xact_lock keys.
const BOARD_OWNER_LOCK_NS = 2271
const BOARD_NOTE_LOCK_NS = 7319

/**
 * A session lock keeps the next writer out until publication, even after
 * COMMIT. Only committed changes reach subscribers. If release is uncertain,
 * destroy this pool connection so the next borrower cannot inherit the lock.
 */
async function pgWithBoardNoteLock(boardId, write) {
	const key = [BOARD_NOTE_LOCK_NS, boardId]
	const client = await pool.connect()
	const publications = []
	let locked = false
	let transaction = false
	let discard = false
	// A checked-out client has no pool error listener. During delivery a
	// disconnect can arrive with no query in flight to reject.
	const onDisconnect = () => { discard = true }
	client.on('error', onDisconnect)
	try {
		await client.query('BEGIN')
		transaction = true
		await client.query("SET LOCAL lock_timeout = '5s'")
		await client.query('SELECT pg_advisory_lock($1, hashtext($2))', key)
		locked = true
		const result = await write(client, fn => publications.push(fn))
		await client.query('COMMIT')
		transaction = false
		for (const publish of publications) await publish()
		return result
	} catch (error) {
		if (!locked) discard = true
		if (transaction) {
			try { await client.query('ROLLBACK') } catch { discard = true }
		}
		throw error
	} finally {
		if (locked && !discard) {
			try {
				const { rows } = await client.query('SELECT pg_advisory_unlock($1, hashtext($2)) AS released', key)
				discard ||= rows[0]?.released !== true
			} catch { discard = true }
		}
		try { client.release(discard) }
		finally { client.off('error', onDisconnect) }
	}
}

// Keep writes and their asynchronous publications in order on one worker.
// The next writer proceeds even if the previous writer failed.
const memoryNoteQueues = new Map()
async function memWithBoardNoteLock(boardId, write) {
	const previous = memoryNoteQueues.get(boardId) ?? Promise.resolve()
	const current = previous.catch(() => {}).then(async () => {
		const publications = []
		const result = await write(null, fn => publications.push(fn))
		for (const publish of publications) await publish()
		return result
	})
	memoryNoteQueues.set(boardId, current)
	try { return await current }
	finally {
		if (memoryNoteQueues.get(boardId) === current) memoryNoteQueues.delete(boardId)
	}
}

// Check the session after any previous erasure of this owner and before
// taking shared storage locks. A later erasure waits for this write to commit.
async function withBoardOwner(ownerId, verifyActive, write, lockedClient = null) {
	if (!ownerId) return write(lockedClient ?? pool)
	async function checkedWrite(client) {
		await client.query("SET LOCAL lock_timeout = '2s'")
		await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [BOARD_OWNER_LOCK_NS, ownerId])
		if (verifyActive) await verifyActive()
		return write(client)
	}
	// A note creation already holds the board lock. Reusing its transaction
	// avoids waiting for a second pool slot while the first one is held.
	return lockedClient ? checkedWrite(lockedClient) : boardTransaction(checkedWrite)
}

function pgGetBoard(boardId) {
	return sql(`
		SELECT board_id, title, slug, background, last_activity
		  FROM board
		 WHERE board_id = $1
	`, [boardId]).then(rows => rows[0])
}

function pgGetBoardBySlug(slug) {
	return sql(`
		SELECT board_id, title, slug, background, last_activity
		  FROM board
		 WHERE slug = $1
	`, [slug]).then(rows => rows[0])
}

/** Returns the 100 most recent boards. Capped to prevent unbounded queries. */
function pgListBoards() {
	return sql(`
		SELECT board_id, title, slug, last_activity
		  FROM board
	  ORDER BY created_at DESC
	  LIMIT 100
	`)
}

/**
 * Bump a board's last_activity timestamp to now.
 * Called on every meaningful user action (note CRUD, settings, arrangements).
 * Returns the updated board so callers can broadcast the new timestamp.
 */
function pgTouchBoard(boardId) {
	return sql(`
		UPDATE board SET last_activity = now()
		 WHERE board_id = $1
	 RETURNING board_id, title, slug, background, last_activity
	`, [boardId]).then(rows => rows[0])
}

/**
 * Delete a board and all its notes (notes cascade via FK).
 * Used by the cleanup job to remove stale boards.
 */
function pgDeleteBoard(boardId, queryable = pool) {
	return sql(`DELETE FROM board WHERE board_id = $1`, [boardId], queryable)
}

/**
 * Atomically delete boards that are still stale at statement execution time.
 * Returning the deleted rows lets the caller publish exactly what committed,
 * without a SELECT/DELETE race against a concurrent touchBoard().
 */
function pgDeleteStaleBoards(maxAgeMs, protectedSlugs = [], queryable = pool) {
	return sql(`
		WITH candidates AS MATERIALIZED (
			SELECT b.board_id FROM board b WHERE last_activity < statement_timestamp() - ($1 * interval '1 millisecond') AND slug != ALL($2::text[])
			  AND NOT EXISTS (SELECT 1 FROM board_capacity_usage u WHERE u.scope = 'board:' || b.board_id::text AND u.notes > $4)
			ORDER BY last_activity, board_id LIMIT $3 FOR UPDATE SKIP LOCKED
		)
		DELETE FROM board b USING candidates c
		 WHERE b.board_id = c.board_id AND b.last_activity < statement_timestamp() - ($1 * interval '1 millisecond') AND b.slug != ALL($2::text[])
		 RETURNING b.board_id, b.title, b.slug
	`, [maxAgeMs, protectedSlugs, BOARD_COMPACTION_BATCH, BOARD_LIMITS.board.notes], queryable)
}

/**
 * Ensure a board with the given slug exists. Creates it if missing.
 * Used at startup to guarantee well-known boards (like the stress test board).
 */
async function pgEnsureBoard({ title, slug }) {
	return sql(`
		INSERT INTO board (title, slug)
		     VALUES ($1, $2)
		ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug
		  RETURNING board_id, title, slug, background, last_activity
	`, [title, slug]).then(rows => rows[0])
}

function pgCreateBoard({ title, slug, ownerId = null, sourceId = null, verifyActive = undefined }) {
	return withBoardOwner(ownerId, verifyActive, client => sql(`
		INSERT INTO board (title, slug, capacity_owner, capacity_source)
		VALUES ($1, $2, $3, $4)
		  RETURNING board_id, title, slug, background, last_activity
	`, [title, slug, ownerId, sourceId], client).then(rows => rows[0]))
}

/**
 * Update specific fields on a board. Uses an allowlist pattern:
 * only 'title' and 'background' can be updated, everything else
 * is silently ignored. This prevents clients from modifying fields
 * like board_id or created_at.
 */
async function pgUpdateBoard(boardId, fields) {
	const allowed = ['title', 'background']
	const sets = []
	const params = []
	let i = 1

	for (const key of allowed) {
		if (fields[key] !== undefined) {
			sets.push(`${key} = $${i++}`)
			params.push(fields[key])
		}
	}

	if (sets.length === 0) return pgGetBoard(boardId)

	params.push(boardId)
	const [board] = await sql(`
		UPDATE board
		   SET ${sets.join(', ')}, last_activity = now()
		 WHERE board_id = $${i}
	 RETURNING board_id, title, slug, background, last_activity
	`, params)
	return board
}

/** Minimal query - only fetches the IDs for ownership verification. */
function pgGetNote(noteId, queryable = pool) {
	return sql(`
		SELECT note_id, board_id, content, x, y, color, creator_name,
		       COALESCE(z_index, 0) AS z_index
		  FROM note
		 WHERE note_id = $1
	`, [noteId], queryable).then(rows => rows[0])
}

/** The oldest visible window, ordered identically on every hydration. */
function pgListNotes(boardId, queryable = pool) {
	return sql(`
		  SELECT note_id, board_id, content, x, y, color, creator_name,
		         COALESCE(z_index, 0) AS z_index
		    FROM note
		   WHERE board_id = $1
		     AND NOT is_archived
		ORDER BY created_at, note_id
		LIMIT $2
	`, [boardId, BOARD_LIMITS.board.notes], queryable)
}

function pgCreateNote({ boardId, content, x, y, color, creatorName, ownerId = null, sourceId = null, verifyActive = undefined }, lockedClient = null) {
	// Live clients append under the board lock. Keep hydration and layout
	// order identical even if the clock repeats or moves backward. The last
	// visible timestamp is indexed by board and read in this same statement.
	return withBoardOwner(ownerId, verifyActive, client => sql(`
		INSERT INTO note (board_id, content, x, y, color, creator_name, z_index, capacity_owner, capacity_source, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8, GREATEST(statement_timestamp(),
			(SELECT max(created_at) + interval '1 microsecond' FROM note WHERE board_id = $1 AND NOT is_archived)))
		  RETURNING note_id, board_id, content, x, y, color, creator_name, z_index
	`, [boardId, content, x, y, color, creatorName, ownerId, sourceId], client).then(rows => rows[0]), lockedClient)
}

/** Update specific fields on a note. Same allowlist pattern as pgUpdateBoard. */
async function pgUpdateNote(noteId, fields, queryable = pool, boardId = null) {
	const allowed = ['content', 'x', 'y', 'color', 'z_index']
	const sets = []
	const params = []
	let i = 1

	for (const key of allowed) {
		if (fields[key] !== undefined) {
			sets.push(`${key} = $${i++}`)
			params.push(fields[key])
		}
	}

	if (sets.length === 0) return null

	params.push(noteId)
	let where = `WHERE note_id = $${i++}`
	if (boardId != null) {
		params.push(boardId)
		where += ` AND board_id = $${i}`
	}
	const [note] = await sql(`
		UPDATE note
		   SET ${sets.join(', ')}
		 ${where}
	 RETURNING note_id, board_id, content, x, y, color, creator_name, z_index
	`, params, queryable)
	return note
}

/**
 * Batch update positions and z-index for multiple notes in a single query.
 *
 * Used by the FAB arrangement actions (tidy, rearrange, shuffle, group).
 * Instead of updating notes one-by-one (N queries for N notes), this uses
 * PostgreSQL's unnest() to update all notes in one round trip.
 *
 * Each entry in `updates` must have: { note_id, x, y, z_index }
 */
async function pgBatchUpdateNotes(updates, queryable = pool) {
	if (updates.length === 0) return []
	const ids = updates.map(u => u.note_id)
	const xs = updates.map(u => u.x)
	const ys = updates.map(u => u.y)
	const zs = updates.map(u => u.z_index)
	return sql(`
		UPDATE note AS n
		   SET x = v.x, y = v.y, z_index = v.z
		  FROM unnest($1::uuid[], $2::int[], $3::int[], $4::int[])
		    AS v(id, x, y, z)
		 WHERE n.note_id = v.id
	 RETURNING n.note_id, n.board_id, n.content, n.x, n.y, n.color, n.creator_name, n.z_index
	`, [ids, xs, ys, zs], queryable)
}

function pgDeleteNote(noteId) {
	return sql(`DELETE FROM note WHERE note_id = $1`, [noteId])
}

// ============================================================
// In-memory dev store
// ============================================================

const boardsMap = new Map()
const notesMap = new Map()
const memoryCapacity = createMemoryBoardCapacity()
const noteIdsByBoard = new Map()

function indexNote(note) {
	let ids = noteIdsByBoard.get(note.board_id)
	if (!ids) {
		ids = new Set()
		noteIdsByBoard.set(note.board_id, ids)
	}
	ids.add(note.note_id)
}
function unindexNote(note) {
	const ids = noteIdsByBoard.get(note.board_id)
	if (!ids) return
	ids.delete(note.note_id)
	if (!ids.size) noteIdsByBoard.delete(note.board_id)
}
function boardNotes(boardId) {
	return Array.from(noteIdsByBoard.get(boardId) ?? [], id => notesMap.get(id))
}

function memGetBoard(boardId) {
	const b = boardsMap.get(boardId)
	return b ? { board_id: b.board_id, title: b.title, slug: b.slug, background: b.background, last_activity: new Date(b.last_activity).toISOString() } : undefined
}

function memGetBoardBySlug(slug) {
	for (const b of boardsMap.values()) {
		if (b.slug === slug) return { board_id: b.board_id, title: b.title, slug: b.slug, background: b.background, last_activity: new Date(b.last_activity).toISOString() }
	}
	return undefined
}

function memListBoards() {
	return [...boardsMap.values()]
		.sort((a, b) => b.created_at - a.created_at)
		.slice(0, 100)
		.map(({ board_id, title, slug, last_activity }) => ({ board_id, title, slug, last_activity: new Date(last_activity).toISOString() }))
}

async function memTouchBoard(boardId) {
	const b = boardsMap.get(boardId)
	if (!b) return undefined
	b.last_activity = Date.now()
	return { board_id: b.board_id, title: b.title, slug: b.slug, background: b.background, last_activity: new Date(b.last_activity).toISOString() }
}

function memDeleteBoard(boardId) {
	const board = boardsMap.get(boardId)
	if (!board) return
	memoryCapacity.change('board', board, null)
	boardsMap.delete(boardId)
	for (const id of noteIdsByBoard.get(boardId) ?? []) memDeleteNote(id)
	noteUndo.prune()
}

function memDeleteStaleBoards(maxAgeMs, protectedSlugs = []) {
	const cutoff = Date.now() - maxAgeMs
	const deleted = []
	for (const board of boardsMap.values()) {
		if (board.last_activity >= cutoff || protectedSlugs.includes(board.slug)) continue
		deleted.push({ board_id: board.board_id, title: board.title, slug: board.slug })
		memDeleteBoard(board.board_id)
		if (deleted.length === BOARD_COMPACTION_BATCH) break
	}
	return deleted
}

async function memEnsureBoard({ title, slug }) {
	const existing = memGetBoardBySlug(slug)
	if (existing) return existing
	return memCreateBoard({ title, slug })
}

function memCreateBoard({ title, slug, ownerId = null, sourceId = null }) {
	if (memGetBoardBySlug(slug)) throw Object.assign(new Error('Board slug already exists'), { code: '23505' })
	const board = {
		board_id: crypto.randomUUID(),
		capacity_owner: ownerId,
		capacity_source: sourceId,
		title,
		slug,
		background: '#f5f5f4',
		last_activity: Date.now(),
		created_at: Date.now()
	}
	memoryCapacity.change('board', null, board)
	boardsMap.set(board.board_id, board)
	return { board_id: board.board_id, title: board.title, slug: board.slug, background: board.background, last_activity: new Date(board.last_activity).toISOString() }
}

function memUpdateBoard(boardId, fields) {
	const board = boardsMap.get(boardId)
	if (!board) return undefined
	const next = { ...board }
	for (const key of ['title', 'background']) {
		if (fields[key] !== undefined) next[key] = fields[key]
	}
	memoryCapacity.change('board', board, next)
	Object.assign(board, next)
	board.last_activity = Date.now()
	return { board_id: board.board_id, title: board.title, slug: board.slug, background: board.background, last_activity: new Date(board.last_activity).toISOString() }
}

function memGetNote(noteId) {
	const n = notesMap.get(noteId)
	if (!n) return undefined
	return {
		note_id: n.note_id, board_id: n.board_id, content: n.content,
		x: n.x, y: n.y, color: n.color, creator_name: n.creator_name,
		z_index: n.z_index ?? 0
	}
}

function memListNotes(boardId) {
	return boardNotes(boardId)
		.filter(n => !n.is_archived)
		.sort((a, b) => a.created_at - b.created_at || a.note_id.localeCompare(b.note_id))
		.slice(0, BOARD_LIMITS.board.notes)
		.map(({ note_id, board_id, content, x, y, color, creator_name, z_index }) => ({
			note_id, board_id, content, x, y, color, creator_name, z_index: z_index ?? 0
		}))
}

function memCreateNote({ boardId, content, x, y, color, creatorName, ownerId = null, sourceId = null }) {
	assertNoteCoords([{ x: x ?? 200, y: y ?? 200 }])
	const note = {
		note_id: crypto.randomUUID(),
		board_id: boardId,
		capacity_owner: ownerId,
		capacity_source: sourceId,
		content: content ?? '',
		x: x ?? 200,
		y: y ?? 200,
		color: color ?? '#fef08a',
		creator_name: creatorName,
		z_index: 0,
		is_archived: false,
		// Match the per-board order of pgCreateNote at millisecond precision.
		created_at: boardNotes(boardId).reduce((time, row) => Math.max(time, row.created_at + 1), Date.now())
	}
	if (!boardsMap.has(boardId)) throw Object.assign(new Error('Board does not exist'), { code: '23503' })
	memoryCapacity.change('note', null, note)
	notesMap.set(note.note_id, note)
	indexNote(note)
	return { note_id: note.note_id, board_id: note.board_id, content: note.content, x: note.x, y: note.y, color: note.color, creator_name: note.creator_name, z_index: note.z_index }
}

function memUpdateNote(noteId, fields, _queryable = null, boardId = null) {
	const note = notesMap.get(noteId)
	if (!note || (boardId != null && note.board_id !== boardId)) return null
	assertNoteCoords([fields])
	const next = { ...note }
	for (const key of ['content', 'x', 'y', 'color', 'z_index']) {
		if (fields[key] !== undefined) next[key] = fields[key]
	}
	if (fields.content !== undefined || fields.color !== undefined) memoryCapacity.change('note', note, next)
	Object.assign(note, next)
	return { note_id: note.note_id, board_id: note.board_id, content: note.content, x: note.x, y: note.y, color: note.color, creator_name: note.creator_name, z_index: note.z_index }
}

function memBatchUpdateNotes(updates) {
	// Checked whole before the first write, as the one Postgres statement is.
	assertNoteCoords(updates)
	const results = []
	for (const u of updates) {
		const note = notesMap.get(u.note_id)
		if (!note) continue
		note.x = u.x
		note.y = u.y
		note.z_index = u.z_index
		results.push({ note_id: note.note_id, board_id: note.board_id, content: note.content, x: note.x, y: note.y, color: note.color, creator_name: note.creator_name, z_index: note.z_index })
	}
	return results
}

function memDeleteNote(noteId) {
	const note = notesMap.get(noteId)
	if (note) {
		memoryCapacity.change('note', note, null)
		unindexNote(note)
	}
	notesMap.delete(noteId)
}

// ============================================================
// Export the right implementation based on environment
// ============================================================

const noteUndo = pool ? postgresNoteUndo(pool) : memoryNoteUndo(boardsMap, notesMap, Date.now, {
	release: note => memoryCapacity.change('note', note, null), removed: unindexNote, restored: indexNote
})

/** A historic board can have more visible notes than a single subscription
 * can return. For an interactive deletion or restore on one of those boards,
 * derive only the entering and leaving IDs under a parent lock. Modern boards
 * fit in one window and use the ordinary receipt statement.
 */
async function mutateNoteWindowOnClient(client, method, boardId, token, actorId, knownOversized = false) {
	if (!knownOversized) {
		const [oversized] = await sql("SELECT 1 FROM board_capacity_usage WHERE scope = 'board:' || $1 AND notes > $2",
			[boardId, BOARD_LIMITS.board.notes], client)
		if (!oversized) return postgresNoteUndo(client)[method](boardId, token, actorId)
	}

	await client.query('SELECT board_id FROM board WHERE board_id = $1 FOR UPDATE', [boardId])
	const ids = async () => (await sql(`
		SELECT note_id FROM note WHERE board_id = $1 AND NOT is_archived
		ORDER BY created_at, note_id LIMIT $2
	`, [boardId, BOARD_LIMITS.board.notes], client)).map(row => row.note_id)
	const before = new Set(await ids())
	const result = await postgresNoteUndo(client)[method](boardId, token, actorId)
	if (!result) return null
	const ordered = await ids()
	const after = new Set(ordered)
	const surviving = [...before].filter(id => after.has(id))
	const inserted = ordered.filter(id => !before.has(id))
	const appended = [...surviving, ...inserted]
	// CRUD appends a created row. A historic middle restore needs the
	// framework's ordered replacement, preserving keyboard and z-index ties.
	if (appended.some((id, i) => id !== ordered[i])) {
		Object.defineProperty(result, BOARD_WINDOW_EVENTS, { value: [
			{ event: 'refreshed', notes: await pgListNotes(boardId, client) }
		] })
		return result
	}
	const events = []
	for (const id of before) if (!after.has(id)) events.push({ event: 'deleted', note_id: id })
	for (const id of inserted) events.push({ event: 'created', note_id: id, note: await pgGetNote(id, client) })
	Object.defineProperty(result, BOARD_WINDOW_EVENTS, { value: events })
	return result
}

async function mutateNoteWindow(method, boardId, token, actorId, client = null) {
	if (client) return mutateNoteWindowOnClient(client, method, boardId, token, actorId)
	const [oversized] = await sql("SELECT 1 FROM board_capacity_usage WHERE scope = 'board:' || $1 AND notes > $2",
		[boardId, BOARD_LIMITS.board.notes])
	if (!oversized) return noteUndo[method](boardId, token, actorId)
	return boardTransaction(client => mutateNoteWindowOnClient(client, method, boardId, token, actorId, true))
}

export const deleteNoteWithUndo = pool ? (boardId, noteId, actorId, client = null) => mutateNoteWindow('remove', boardId, noteId, actorId, client) : noteUndo.remove
export const listNoteDeletions = noteUndo.list
export const restoreDeletedNote = pool ? (boardId, token, actorId, client = null) => mutateNoteWindow('restore', boardId, token, actorId, client) : noteUndo.restore
export const pruneNoteDeletions = noteUndo.prune

export const getNote = pool ? pgGetNote : memGetNote
export const getBoard = pool ? pgGetBoard : memGetBoard
export const getBoardBySlug = pool ? pgGetBoardBySlug : memGetBoardBySlug
export const listBoards = pool ? pgListBoards : memListBoards
export const createBoard = pool ? pgCreateBoard : memCreateBoard
export const updateBoard = pool ? pgUpdateBoard : memUpdateBoard
export const touchBoard = pool ? pgTouchBoard : memTouchBoard
export const deleteBoard = pool ? pgDeleteBoard : memDeleteBoard
export const deleteStaleBoards = pool ? pgDeleteStaleBoards : memDeleteStaleBoards
export const listNotes = pool ? pgListNotes : memListNotes
export const createNote = pool ? pgCreateNote : memCreateNote
export const updateNote = pool ? pgUpdateNote : memUpdateNote
export const withBoardNoteLock = pool ? pgWithBoardNoteLock : memWithBoardNoteLock
export const batchUpdateNotes = pool ? pgBatchUpdateNotes : memBatchUpdateNotes
export const ensureBoard = pool ? pgEnsureBoard : memEnsureBoard
export const deleteNote = pool ? pgDeleteNote : memDeleteNote



/** Retire a bounded part of one expired grandfathered board before its final FK cascade. */
export async function compactOversizedStaleBoard(maxAgeMs, protectedSlugs, queryable = pool) {
	if (!pool) return []
	return sql('SELECT * FROM board_retire_oversized_stale($1,$2,$3)', [maxAgeMs, protectedSlugs, BOARD_LIMITS.board.notes], queryable)
}

/** Bounded age-based reclamation for the long-lived example board. */
export async function compactProtectedNotes(slug, now = undefined, queryable = pool) {
	if (slug !== 'stress-me-out') return []
	if (pool) return sql(`
		WITH target AS MATERIALIZED (SELECT board_id FROM board WHERE slug = $1 FOR UPDATE SKIP LOCKED)
		SELECT e.* FROM target CROSS JOIN LATERAL board_retire_note_prefix(target.board_id,
		       COALESCE($2::timestamptz, statement_timestamp()) - ($3 * interval '1 millisecond'), false, $4) e
	`, [slug, now === undefined ? null : new Date(now), PROTECTED_NOTE_AGE_MS, BOARD_LIMITS.board.notes], queryable)
	const cutoff = (now ?? Date.now()) - PROTECTED_NOTE_AGE_MS
	const board = memGetBoardBySlug(slug)
	if (!board) return []
	const old = boardNotes(board.board_id).filter(n => n.created_at < cutoff)
		.sort((a, b) => a.created_at - b.created_at || a.note_id.localeCompare(b.note_id)).slice(0, BOARD_COMPACTION_BATCH)
	for (const n of old) memDeleteNote(n.note_id)
	return old.filter(n => !n.is_archived).map(({ board_id, note_id }) => ({ event: 'deleted', board_id, note_id }))
}

/** The largest single board, visitor or network use for each fixed dimension. */
export async function boardCapacitySamples() {
	if (!pool) return memoryCapacity.samples()
	const rows = await sql(`
		SELECT l.kind, l.boards AS board_cap, l.notes AS note_cap, l.bytes AS byte_cap,
		       coalesce(max(u.boards), 0) AS boards, coalesce(max(u.notes), 0) AS notes, coalesce(max(u.bytes), 0) AS bytes
		  FROM board_capacity_limit l LEFT JOIN board_capacity_usage u
		    ON split_part(u.scope, ':', 1) = l.kind AND u.scope <> 'visitor:legacy'
		 GROUP BY l.kind, l.boards, l.notes, l.bytes
	`)
	return rows.map(row => ({ kind: row.kind, boards: Number(row.boards), notes: Number(row.notes), bytes: Number(row.bytes),
		limits: { boards: Number(row.board_cap), notes: Number(row.note_cap), bytes: Number(row.byte_cap) } }))
}

export async function forgetBoardCapacityOwner(userId) {
	if (pool) return withBoardOwner(userId, null, async client => {
		// Each supported undo statement locks its parent FOR KEY SHARE before
		// moving a row. Lock all affected parents in a stable order, then use
		// a fresh statement snapshot to see the committed note or receipt.
		await client.query(`
			SELECT b.board_id FROM board b WHERE b.board_id IN (
				SELECT board_id FROM board WHERE capacity_owner = $1::uuid
				UNION SELECT board_id FROM note WHERE capacity_owner = $1::uuid
				UNION SELECT board_id FROM note_deletion WHERE snapshot->>'capacity_owner' = $1::text
			) ORDER BY b.board_id FOR UPDATE OF b
		`, [userId])
		const [result] = await sql(`
			WITH boards AS (UPDATE board SET capacity_owner = $2::uuid WHERE capacity_owner = $1::uuid RETURNING 1),
			notes AS (UPDATE note SET capacity_owner = $2::uuid WHERE capacity_owner = $1::uuid RETURNING 1),
			receipts AS (UPDATE note_deletion SET snapshot = jsonb_set(snapshot, '{capacity_owner}', to_jsonb($2::text))
			            WHERE snapshot->>'capacity_owner' = $1::text RETURNING 1)
			SELECT (SELECT count(*) FROM boards) + (SELECT count(*) FROM notes) + (SELECT count(*) FROM receipts) AS changed
		`, [userId, DETACHED_BOARD_OWNER], client)
		return Number(result.changed)
	})
	let changed = 0
	function detach(kind, row) {
		memoryCapacity.change(kind, row, { ...row, capacity_owner: DETACHED_BOARD_OWNER })
		row.capacity_owner = DETACHED_BOARD_OWNER
	}
	for (const [kind, records] of [['board', boardsMap], ['note', notesMap]]) {
		for (const row of records.values()) {
			if (row.capacity_owner !== userId) continue
			detach(kind, row)
			changed++
		}
	}
	return changed + noteUndo.detachOwner(userId, note => detach('note', note))
}

/**
 * Run a critical section while holding a session-scoped advisory lock.
 *
 * The acquire and release queries deliberately use the same checked-out
 * client. Calling pool.query() for each statement can select two different
 * backend sessions, leaving the original session lock stranded in the pool.
 * Returns undefined when another replica already holds the lock.
 */
export async function withAdvisoryLock(lockId, criticalSection) {
	return runWithAdvisoryLock(pool, lockId, criticalSection)
}
