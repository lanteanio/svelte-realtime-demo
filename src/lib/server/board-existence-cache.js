import { createBoardCache } from './board-cache.js'

/**
 * Bounded short-TTL cache for board existence checks (`observeBoard` /
 * `participateBoard`). Caches both positive and negative results for 10s so
 * reconnect bursts and invalid board-id floods cannot saturate the PG pool.
 *
 * No $lib imports so unit tests can drive it directly.
 */

const DEFAULT_TTL_MS = 10_000
const DEFAULT_MAX_ENTRIES = 1024
const present = Promise.resolve(true)
const absent = Promise.resolve(false)

/**
 * @param {(boardId: string) => unknown} lookup
 * @param {{ ttlMs?: number, maxEntries?: number, now?: () => number }} [options]
 */
export function createBoardExistenceCache(lookup, { ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES, now = Date.now } = {}) {
	const find = async id => Boolean(await lookup(id))
	const cache = createBoardCache({ ttlMs, maxEntries, now }, find)
	return {
		/** @param {string} boardId @returns {Promise<boolean>} */
		exists(boardId) {
			try {
				const result = cache.load(boardId)
				return typeof result === 'boolean' ? (result ? present : absent) : result
			} catch (error) {
				return Promise.reject(error)
			}
		},
		prime(boardId, exists) {
			cache.prime(boardId, Boolean(exists))
		},
		invalidate: cache.invalidate,
		clear: cache.clear
	}
}
