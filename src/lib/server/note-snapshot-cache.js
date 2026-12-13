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

const observed = new WeakSet()
// Enough for the fleet's 256 boards in all three scopes plus churn.
const MAX_NOTE_TOPICS = 1024
const gap = { source: 'board-notes', reason: 'out-of-order' }
function gapOptions(options) {
	return { ...options, seq: false, epoch: undefined, relay: false, jitterMs: 100 }
}

function sameHead(head, seq, epoch) {
	return head && head.seq === seq && head.epoch === epoch
}

/**
 * Observe the worker's local delivery surface before the bus wraps it.
 * A local commit can overtake a peer relay even though Redis stored both
 * in order. A late arrangement may still move other rows, so replace that
 * delivery with a local snapshot request to recover every affected note.
 */
export function observeBoardNoteDelivery(platform, cache = boardNoteSnapshots) {
	if (!platform || observed.has(platform)) return
	observed.add(platform)
	// A subscribe can read past relays still on the wire. Redis identifies
	// the current epoch, but only deliveries establish sequence order.
	const heads = new Map()

	function observeHead(topic, options, reading = false) {
		if (typeof topic !== 'string' || !topic.endsWith(':notes') || !BOARD_NOTES_TOPIC_RE.test(topic)) return false
		const seq = options?.seq
		const epoch = options?.epoch
		const state = heads.get(topic)
		const head = state?.delivered
		if (reading && state) {
			// A confirmed rollover already prompted a reload. Its first
			// remaining relay can start a fresh delivery sequence.
			if (state.gapEpoch !== undefined && state.gapEpoch === epoch && head?.epoch !== epoch) {
				state.delivered = undefined
			}
			state.gapEpoch = undefined
			if (sameHead(state.read, seq, epoch)) return false
			if (sameHead(head, seq, epoch)) {
				state.read = head
				return false
			}
		}
		cache.invalidateTopic(topic)
		if (!Number.isSafeInteger(seq) || seq < 0) return false
		// Epochs are opaque. A delayed relay cannot replace the epoch
		// confirmed by a snapshot, even if several old rows arrive together.
		const read = state?.read
		if (!reading && (read?.epoch || read?.seq) && read.epoch !== epoch) {
			state.gapEpoch = epoch
			return true
		}
		if (!reading && head && head.epoch === epoch && seq < head.seq) return true
		if (state) heads.delete(topic)
		else if (heads.size >= MAX_NOTE_TOPICS) heads.delete(heads.keys().next().value)
		const cursors = state ?? { read: undefined, delivered: undefined, gapEpoch: undefined }
		heads.set(topic, cursors)
		if (reading) {
			cursors.read = { seq, epoch }
			return false
		}
		cursors.delivered = { seq, epoch }
		// The first publish assigns an epoch to a previously empty topic.
		return Boolean(head?.seq && head.epoch !== epoch)
	}

	// The dispatcher reads the cursor before calling the loader. Redis can
	// already contain a commit whose relay has not reached this worker. In
	// that case detach both warm and pending loads before returning the head.
	const replay = platform.replay
	if (typeof replay?.read === 'function') {
		platform.replay = {
			...replay,
			async read(topic, ...args) {
				const result = await replay.read(topic, ...args)
				observeHead(topic, result, true)
				return result
			}
		}
	}

	for (const method of ['publish', 'deliverReceived']) {
		if (typeof platform[method] !== 'function') continue
		const send = platform[method].bind(platform)
		platform[method] = function (topic, event, data, options) {
			if (observeHead(topic, options)) return send(topic, '__realtime.gap', gap, gapOptions(options))
			return send(topic, event, data, options)
		}
	}
	if (typeof platform.publishBatched === 'function') {
		const publishBatched = platform.publishBatched.bind(platform)
		platform.publishBatched = function (messages, options) {
			let local = messages
			if (Array.isArray(messages)) {
				for (let i = 0; i < messages.length; i++) {
					const message = messages[i]
					if (!observeHead(message?.topic, message?.options)) continue
					if (local === messages) local = messages.slice()
					local[i] = { topic: message.topic, event: '__realtime.gap', data: gap, options: gapOptions(message.options) }
				}
			}
			return publishBatched(local, options)
		}
	}
}
