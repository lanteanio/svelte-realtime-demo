/**
 * Per-user chaos runs and multi-tab subscriber refcounts.
 *
 * Keeping per-socket subscription tracking here prevents closing one tab from
 * killing an active run still watched by a second tab, while cleaning up runs
 * on SPA navigation (unsubscribe) and socket disconnect (onClose).
 */

export const MAX_CHAOS_RUNS = 512

/** @type {Map<string, { runId: string, tenantId: string | null, seed: number, dropRate: number, tickN: number, deliveredN: number, rng: () => number }>} */
export const states = new Map()

/** @type {Map<string, Set<object>>} */
const userSockets = new Map()

/** @type {WeakMap<object, string>} */
const socketUser = new WeakMap()

/** @type {(() => void) | null} */
let onEmptyCallback = null

/** @param {(() => void) | null} fn */
export function setOnEmpty(fn) {
	onEmptyCallback = fn
}

/** @param {string} userId */
export function deleteRun(userId) {
	if (states.delete(userId) && states.size === 0) {
		onEmptyCallback?.()
	}
}

/** @param {object | undefined} ws @param {string | undefined} userId */
export function trackSubscriber(ws, userId) {
	if (!ws || !userId) return
	let sockets = userSockets.get(userId)
	if (!sockets) {
		sockets = new Set()
		userSockets.set(userId, sockets)
	}
	sockets.add(ws)
	socketUser.set(ws, userId)
}

/** @param {object | undefined} ws @param {string | undefined} userId */
export function untrackSubscriber(ws, userId) {
	const id = userId || (ws ? socketUser.get(ws) : undefined)
	if (!id) return
	if (ws) socketUser.delete(ws)
	const sockets = userSockets.get(id)
	if (!sockets) {
		deleteRun(id)
		return
	}
	if (ws) sockets.delete(ws)
	if (sockets.size === 0) {
		userSockets.delete(id)
		deleteRun(id)
	}
}

// Remove the run when the visitor's last subscribed socket disconnects.
export function onClose(ws) {
	const userId = (ws ? socketUser.get(ws) : undefined) ?? ws?.getUserData?.()?.id
	if (!userId) return
	untrackSubscriber(ws, userId)
}
