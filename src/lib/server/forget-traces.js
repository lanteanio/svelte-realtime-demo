/**
 * The forget demo's trace log: rows a visitor writes on purpose so Forget me
 * has something of theirs to erase. There is one list per identity, whatever
 * tenant the session carries, so the audit count and the erasure both cover
 * the identity as a whole. The key is built here and nowhere else.
 *
 * No $lib imports: the Redis tests load this module as it is.
 */

export const TRACE_TTL_SECONDS = 3600

/** @param {string} userId */
export function traceLogKey(userId) {
	return `demos:forget:log:${userId}`
}

/**
 * Delete an identity's trace log. The count and the delete run in one
 * transaction, so the count is exactly what was deleted.
 * @param {{ multi(): any }} client
 * @param {string} userId
 * @returns {Promise<number>} rows deleted
 */
export async function eraseTraceLog(client, userId) {
	const key = traceLogKey(userId)
	const results = await client.multi().llen(key).del(key).exec()
	if (!Array.isArray(results)) throw new Error('trace log erasure did not run')
	for (const [error] of results) if (error) throw error
	return Number(results[0][1])
}
