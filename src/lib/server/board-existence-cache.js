/**
 * Bounded short-TTL cache for board existence checks (`observeBoard` /
 * `participateBoard`). Caches both positive and negative results for 10s so
 * reconnect bursts and invalid board-id floods cannot saturate the PG pool.
 *
 * No $lib imports so unit tests can drive it directly.
 */

const DEFAULT_TTL_MS = 10_000
const DEFAULT_MAX_ENTRIES = 1024

/**
 * @param {(boardId: string) => Promise<unknown>} lookup
 * @param {{ ttlMs?: number, maxEntries?: number, now?: () => number }} [options]
 */
export function createBoardExistenceCache(lookup, { ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES, now = Date.now } = {}) {
	/** @type {Map<string, { exists: boolean, expiresAt: number }>} */
	const cache = new Map()
	/** @type {Map<string, Promise<boolean>>} */
	const inFlight = new Map()
	/** @type {Map<string, number>} */
	const versions = new Map()

	function bumpVersion(boardId) {
		const next = (versions.get(boardId) ?? 0) + 1
		if (versions.size >= maxEntries * 2) versions.clear()
		versions.set(boardId, next)
		return next
	}

	function setEntry(boardId, exists) {
		if (cache.has(boardId)) cache.delete(boardId)
		else if (cache.size >= maxEntries) {
			const oldest = cache.keys().next().value
			if (oldest !== undefined) cache.delete(oldest)
		}
		cache.set(boardId, { exists, expiresAt: now() + ttlMs })
	}

	return {
		/** @param {string} boardId @returns {Promise<boolean>} */
		async exists(boardId) {
			const cached = cache.get(boardId)
			if (cached && cached.expiresAt > now()) return cached.exists
			if (cached) cache.delete(boardId)

			const pending = inFlight.get(boardId)
			if (pending) return pending

			const version = versions.get(boardId) ?? 0
			const promise = Promise.resolve(lookup(boardId))
				.then((row) => {
					const found = Boolean(row)
					if ((versions.get(boardId) ?? 0) === version) setEntry(boardId, found)
					return found
				})
				.finally(() => {
					if (inFlight.get(boardId) === promise) inFlight.delete(boardId)
				})
			inFlight.set(boardId, promise)
			return promise
		},
		/** @param {string} boardId */
		invalidate(boardId) {
			bumpVersion(boardId)
			cache.delete(boardId)
			inFlight.delete(boardId)
		},
		/** @param {string} boardId @param {boolean} exists */
		prime(boardId, exists) {
			bumpVersion(boardId)
			inFlight.delete(boardId)
			setEntry(boardId, Boolean(exists))
		},
		clear() {
			cache.clear()
			inFlight.clear()
			versions.clear()
		}
	}
}
