const TICK_MS = 1_000
const RETRY_MS = 60_000
const MAX_PER_TICK = 32

/**
 * Refresh each cookie session once per worker even when several tabs share it.
 * The worker's socket admission limit also bounds the size of this map.
 *
 * @param {{
 *   lookup: (sessionId: string) => Promise<object | null>,
 *   expire: (ws: any) => void,
 *   intervalMs?: number
 * }} options
 */
export function createSessionRenewal({ lookup, expire, intervalMs = 20 * 60 * 1000 }) {
	/** @type {Map<string, { sockets: Set<any>, due: number }>} */
	const sessions = new Map()
	/** @type {ReturnType<typeof setInterval> | undefined} */
	let timer
	let busy = false

	async function refresh(id, entry) {
		entry.due = Date.now() + intervalMs
		let identity
		try {
			identity = await lookup(id)
		} catch {
			// A store timeout says nothing about whether the cookie is valid.
			entry.due = Date.now() + RETRY_MS
			return
		}
		if (identity || sessions.get(id) !== entry) return
		sessions.delete(id)
		for (const ws of entry.sockets) expire(ws)
	}

	async function tick() {
		if (busy || sessions.size === 0) return
		busy = true
		try {
			const now = Date.now()
			const pending = []
			for (const [id, entry] of sessions) {
				if (entry.due > now) continue
				pending.push(refresh(id, entry))
				if (pending.length === MAX_PER_TICK) break
			}
			if (pending.length) await Promise.allSettled(pending)
		} finally {
			busy = false
		}
	}

	return {
		start() {
			if (timer) return
			timer = setInterval(tick, TICK_MS)
			timer.unref?.()
		},
		track(id, ws) {
			if (!id) return
			let entry = sessions.get(id)
			if (!entry) {
				entry = { sockets: new Set(), due: Date.now() + intervalMs }
				sessions.set(id, entry)
			}
			entry.sockets.add(ws)
		},
		untrack(id, ws) {
			if (!id) return
			const entry = sessions.get(id)
			if (!entry) return
			entry.sockets.delete(ws)
			if (entry.sockets.size === 0) sessions.delete(id)
		},
		stop() {
			clearInterval(timer)
			timer = undefined
			sessions.clear()
		}
	}
}
