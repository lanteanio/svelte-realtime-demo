/**
 * The privacy demo's round marker: one Redis set per wall-clock minute with
 * the ids of everyone who submitted a mood in it. The page reads its size as
 * the distinct-contributor hint. A set is only written during its own minute
 * and expires ROUND_TTL_SECONDS after its last write, so in any minute the
 * sets of that minute and the three before it can still exist.
 *
 * No $lib imports: the Redis tests load this module as it is.
 */

export const ROUND_TTL_SECONDS = 180
const MINUTE_MS = 60_000

/** @param {number} minute */
export function roundSetKey(minute) {
	return `demos:privacy:contributors:${minute}`
}

/** @param {number} now epoch ms */
export function roundOf(now) {
	return Math.floor(now / MINUTE_MS)
}

/**
 * Take one visitor out of every round set that can still exist. One minute
 * past the current one is included as well, for a replica whose clock runs
 * ahead across a minute boundary.
 * @param {{ multi(): any }} client
 * @param {string} userId
 * @param {number} now epoch ms
 * @returns {Promise<number>} memberships removed
 */
export async function forgetRoundContributor(client, userId, now) {
	const minute = roundOf(now)
	const oldest = minute - Math.ceil(ROUND_TTL_SECONDS / 60)
	const tx = client.multi()
	for (let round = minute + 1; round >= oldest; round--) tx.srem(roundSetKey(round), userId)
	const results = await tx.exec()
	if (!Array.isArray(results)) throw new Error('privacy round erasure did not run')
	let removed = 0
	for (const [error, count] of results) {
		if (error) throw error
		removed += Number(count)
	}
	return removed
}
