/**
 * Per-board note snapshot cache with single-flight join coalescing and a short
 * TTL. Prevents a burst of concurrent board joins from stampeding the Postgres
 * connection pool while invalidating immediately on any local or peer mutation.
 */

const DEFAULT_TTL_MS = 150
const DEFAULT_MAX_BOARDS = 256
const BOARD_NOTES_TOPIC_RE = /(?:^|\/)board:([0-9a-f-]+):notes$/i

/**
 * Create a bounded single-flight + short-TTL snapshot cache keyed by boardId.
 *
 * @param {{ ttlMs?: number, maxBoards?: number, now?: () => number }} [options]
 */
export function createNoteSnapshotCache({
	ttlMs = DEFAULT_TTL_MS,
	maxBoards = DEFAULT_MAX_BOARDS,
	now = Date.now
} = {}) {
	/** @type {Map<string, { notes: any[], expiresAt: number }>} */
	const snapshots = new Map()
	/** @type {Map<string, Promise<any[]>>} */
	const inflight = new Map()
	/** @type {Map<string, number>} */
	const generations = new Map()

	function bumpGeneration(boardId) {
		const next = (generations.get(boardId) ?? 0) + 1
		generations.set(boardId, next)
		if (generations.size > maxBoards * 2) {
			for (const key of generations.keys()) {
				if (!snapshots.has(key) && !inflight.has(key)) {
					generations.delete(key)
					if (generations.size <= maxBoards) break
				}
			}
		}
		return next
	}

	function storeSnapshot(boardId, notes) {
		if (ttlMs <= 0 || maxBoards <= 0) return
		if (snapshots.has(boardId)) snapshots.delete(boardId)
		else if (snapshots.size >= maxBoards) {
			const oldest = snapshots.keys().next().value
			if (oldest !== undefined) snapshots.delete(oldest)
		}
		snapshots.set(boardId, { notes, expiresAt: now() + ttlMs })
	}

	/**
	 * Load notes for `boardId`, coalescing concurrent joins onto one in-flight
	 * fetch and serving warm snapshots for `ttlMs` when no mutation has landed.
	 *
	 * @param {string} boardId
	 * @param {() => Promise<any[]>} fetchNotes
	 * @param {{ bypassTtl?: boolean }} [options]
	 * @returns {Promise<any[]>}
	 */
	function load(boardId, fetchNotes, { bypassTtl = false } = {}) {
		if (bypassTtl) {
			snapshots.delete(boardId)
		} else {
			const cached = snapshots.get(boardId)
			if (cached) {
				if (cached.expiresAt > now()) return Promise.resolve(cached.notes)
				snapshots.delete(boardId)
			}
		}
		const existing = inflight.get(boardId)
		if (existing) return existing

		const gen = generations.get(boardId) ?? 0
		let pending
		try {
			pending = Promise.resolve(fetchNotes())
		} catch (error) {
			return Promise.reject(error)
		}
		const promise = pending.then((notes) => {
			if (inflight.get(boardId) === promise) inflight.delete(boardId)
			if ((generations.get(boardId) ?? 0) === gen) {
				storeSnapshot(boardId, notes)
			}
			return notes
		}, (error) => {
			if (inflight.get(boardId) === promise) inflight.delete(boardId)
			throw error
		})

		inflight.set(boardId, promise)
		return promise
	}

	/**
	 * Drop any cached snapshot or in-flight join for `boardId` and bump its
	 * generation so an older in-flight query cannot repopulate the cache.
	 *
	 * @param {string} boardId
	 */
	function invalidate(boardId) {
		if (!boardId) return
		const hadSnapshot = snapshots.delete(boardId)
		const hadInflight = inflight.delete(boardId)
		if (hadSnapshot || hadInflight) bumpGeneration(boardId)
	}

	/**
	 * Invalidate the matching board when a durable notes topic publish arrives
	 * locally or from a peer replica. Non-notes topics (including `:moves`) are
	 * ignored in O(1) without regex work.
	 *
	 * @param {unknown} topic
	 */
	function invalidateTopic(topic) {
		if (snapshots.size === 0 && inflight.size === 0) return
		if (typeof topic !== 'string' || !topic.endsWith(':notes')) return
		const match = BOARD_NOTES_TOPIC_RE.exec(topic)
		if (match) invalidate(match[1])
	}

	function clear() {
		snapshots.clear()
		inflight.clear()
		generations.clear()
	}

	return { load, invalidate, invalidateTopic, clear }
}

export const boardNoteSnapshots = createNoteSnapshotCache()
