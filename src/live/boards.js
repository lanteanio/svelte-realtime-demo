// realtime-allow-public -- this anonymous collaborative demo is intentionally public.
/**
 * Board CRUD - live RPCs and streams.
 *
 * live() creates an RPC function that clients can call over WebSocket.
 * live.stream() creates a reactive data stream that clients subscribe to.
 *
 * When a board is created, we publish a 'created' event on the TOPICS.boards
 * topic. Every client subscribed to the boards stream sees the new board
 * appear instantly (no polling, no refetch).
 */

import { live, LiveError } from 'svelte-realtime/server'
import { listBoards, createBoard as dbCreateBoard, deleteStaleBoards, compactProtectedNotes, compactOversizedStaleBoard, withAdvisoryLock } from '$lib/server/db'
import { boardExistence } from '$lib/server/board-existence'
import { boardOwnerBinding } from '$lib/server/board-owner-session'
import { boardWrite } from '$lib/server/board-capacity-metrics'
import { publishToEveryScope } from '$lib/server/tenants'
import { validateBoardTitle } from '$lib/server/validate'
import { TOPICS } from '$lib/server/topics'

// Keep the wire errors in this live module so the client generator includes them.
function writeBoardData(operation) {
	return boardWrite(operation, (code, message) => {
		if (code === 'FULL') throw new LiveError('FULL', message)
		if (code === 'UNAUTHENTICATED') throw new LiveError('UNAUTHENTICATED', message)
		if (code === 'UNAVAILABLE') throw new LiveError('UNAVAILABLE', message)
	})
}

/** How long a board lives without activity (1 hour). */
const BOARD_TTL_MS = 60 * 60 * 1000

/** Slugs that never expire. */
const PROTECTED_SLUGS = ['stress-me-out']

/**
 * Create a new board.
 *
 * The first slug comes from the title. A short suffix distinguishes
 * boards with the same slug without changing the existing board's URL.
 *
 * Wrapped in live.idempotent: a client that double-clicks Create or
 * retries through a flaky reconnect with the same idempotencyKey gets
 * the same board, not duplicates. Short TTL because beyond a minute the
 * user almost certainly intended a second board.
 */
export const createBoard = live.idempotent({ ttl: 60 }, async (ctx, title) => {
	const cleanTitle = validateBoardTitle(title)
	const base = cleanTitle.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('\u00df', 'ss')
		.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/g, '') || 'board'
	let board
	for (let attempt = 0; attempt < 5; attempt++) {
		const slug = attempt === 0 ? base : `${base}-${crypto.randomUUID().slice(0, 8)}`
		try {
			board = await writeBoardData(() => dbCreateBoard({ title: cleanTitle, slug, ...boardOwnerBinding(ctx) }))
			break
		} catch (err) {
			// Postgres unique violation = code 23505. In-memory store throws with 'UNIQUE' in message.
			const isUniqueViolation = err?.code === '23505' || err?.message?.includes('UNIQUE')
			if (!isUniqueViolation || attempt === 4) throw err
		}
	}
	if (!board) throw new LiveError('SERVER_ERROR', 'Could not generate a unique board URL, please try again')
	boardExistence.prime(board.board_id, true)
	publishToEveryScope(ctx, TOPICS.boards, 'created', board)
	return board
})

/**
 * Live stream of all boards.
 *
 * merge: 'crud' means the client automatically applies created/updated/deleted
 * events to its local array, keyed by board_id. So when any user creates a
 * board, every other user's board list updates in real time.
 */
export const boards = live.stream(TOPICS.boards, async () => {
	return listBoards()
}, { merge: 'crud', key: 'board_id' })

/**
 * Cleanup cron - runs every minute.
 *
 * Finds boards that haven't had activity in BOARD_TTL_MS (1 hour)
 * and deletes them. Protected boards (stress-me-out) are exempt.
 *
 * Uses a Postgres advisory lock so only one replica runs the cleanup
 * when multiple instances are deployed. The others skip the tick.
 *
 * Publishes bounded 'deleted' events in each audience so the client
 * removes each board from the list.
 */
const CLEANUP_LOCK_ID = 900001

export const cleanupStaleBoards = live.cron('* * * * *', TOPICS.boards, async (ctx) => {
	await withAdvisoryLock(CLEANUP_LOCK_ID, async (lockClient) => {
		// The conditional DELETE runs on the checked-out lock session and
		// re-checks last_activity atomically, avoiding a touch/delete TOCTOU.
		// It remains deadlock-free even when DATABASE_POOL_MAX=1.
		function publishChanges(rows) {
			for (const row of rows) {
				const data = row.event === 'created' ? row.note : { note_id: row.note_id }
				publishToEveryScope(ctx, TOPICS.notes(row.board_id), row.event, data)
			}
		}
		// Each store operation commits separately on the lock session. Send
		// its projection before the next operation can fail.
		publishChanges(await compactProtectedNotes('stress-me-out', undefined, lockClient))
		publishChanges(await compactOversizedStaleBoard(BOARD_TTL_MS, PROTECTED_SLUGS, lockClient))
		const stale = await deleteStaleBoards(BOARD_TTL_MS, PROTECTED_SLUGS, lockClient)
		if (stale.length > 0) {
			for (const board of stale) {
				boardExistence.invalidate(board.board_id)
				publishToEveryScope(ctx, TOPICS.boards, 'deleted', { board_id: board.board_id })
			}
			console.log(`[cleanup] Deleted ${stale.length} stale board(s): ${stale.map(b => b.slug).join(', ')}`)
		}
	})
})
