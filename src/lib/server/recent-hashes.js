/**
 * A bounded record of recently seen hashes, oldest dropped first.
 *
 * Holds at most `capacity` entries however long the process lives, so a
 * long-lived worker cannot accumulate one entry per distinct hash it was
 * ever shown. Seeing a hash again makes it the newest entry.
 *
 * @param {number} capacity
 */
export function createRecentHashes(capacity) {
	if (!Number.isSafeInteger(capacity) || capacity < 1) throw new TypeError('capacity must be a positive integer')
	/** @type {Set<string>} insertion order is age order */
	const hashes = new Set()
	return {
		/** Record a hash; resolves true when it was not already recorded. */
		remember(hash) {
			const seen = hashes.delete(hash)
			hashes.add(hash)
			if (hashes.size > capacity) hashes.delete(hashes.values().next().value)
			return !seen
		},
		get size() { return hashes.size },
		clear() { hashes.clear() }
	}
}
