/**
 * Ending an identity's access: its session and every socket that carries it,
 * on every replica.
 *
 * Deleting the session stops page loads and WebSocket upgrades from resolving
 * the identity, but a socket that is already open keeps the identity in its
 * userData until it closes, and RPCs never re-read the session. Revocation
 * therefore also closes those sockets: on this process at once, on every other
 * process through a capped Redis stream. Each close is the adapter's protocol
 * revocation, 4403 with the reason `session_revoked`, which the client treats
 * as terminal and reports through its `revoked` store.
 *
 * A stream rather than pub/sub, because pub/sub delivers at most once: a
 * replica that is reconnecting to Redis when a revocation is published would
 * never hear of it and its sockets would keep acting as the erased identity.
 * Each replica reads the stream from the last entry it processed, so it
 * catches up when it is back. At boot it starts a minute back rather than
 * at the newest entry: finding the newest entry needs Redis, and sockets
 * that connect before Redis answers would miss what was written meanwhile.
 * Replaying that minute only closes sockets of identities revoked within it.
 * Entries carry a hash of the identity id, never the id.
 *
 * The socket whose RPC revokes its own identity is kept open so that RPC can
 * answer. Until it closes it refuses every call except the ones named when it
 * was revoked, and every subscribe. While such a call is in flight the socket
 * is left alone by other revocations of the same identity, so two tabs
 * erasing at once both get their answer; each closes once its call settles.
 */

import { createHash, randomUUID } from 'node:crypto'

export const REVOCATION_CLOSE_CODE = 4403
export const REVOCATION_REASON = 'session_revoked'

const STREAM_MAX_LENGTH = 10_000
// Below the app client's 2s command timeout, so an idle read never times out.
const READ_BLOCK_MS = 1_000
const READ_RETRY_MS = 500
// Stream ids are Redis server milliseconds; a minute also absorbs clock skew.
const BOOT_LOOKBACK_MS = 60_000
// An upgrade that resolved the identity just before its session was deleted
// can open after the revocation was applied here; it is closed on open.
const RECENT_REVOCATION_MS = 60_000

// The adapter hands a socket whatever upgrade() returned, own enumerable
// Symbol keys included: its README states that ws.getUserData() returns
// whatever upgrade returned, its changelog that "own enumerable string and
// application-symbol properties are preserved", and its
// upgrade-user-data-real test pins a Symbol key on every surface. A Symbol
// slot keeps the session id out of JSON, Object.keys and the adapter's
// sensitive-key warning.
const SESSION_SLOT = Symbol('identity session')
const REVOKED_SLOT = Symbol('revoked connection')

const NO_CALLS = new Set()
const CLOSING = Object.freeze({ calls: NO_CALLS, pending: 0, closing: true })

/**
 * Record on an identity handed to upgrade() which session it was read from.
 * @template {object} T
 * @param {T} identity
 * @param {string} sessionId
 * @returns {T}
 */
export function attachSession(identity, sessionId) {
	Object.defineProperty(identity, SESSION_SLOT, { value: sessionId, enumerable: true, writable: false, configurable: true })
	return identity
}

/**
 * The session a connection's identity was read from, or null.
 * @param {any} userData
 * @returns {string | null}
 */
export function sessionOf(userData) {
	const sessionId = userData?.[SESSION_SLOT]
	return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null
}

/** @param {string} userId */
export function identityHash(userId) {
	return createHash('sha256').update(userId).digest('hex').slice(0, 32)
}

/** A revocation that could not be carried out; nothing after it may run. */
export class RevocationError extends Error {
	/** @param {string} message @param {unknown} [cause] */
	constructor(message, cause) {
		super(message, cause === undefined ? undefined : { cause })
		this.name = 'RevocationError'
	}
}

const delay = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.() })

/**
 * @param {{
 *   redis: { redis: any, duplicate: (overrides?: object) => any },
 *   streamKey: string,
 *   revokeSession: (sessionId: string, userId: string) => Promise<number>,
 *   closeAfterMs?: number,
 *   now?: () => number
 * }} options `revokeSession` deletes the session when it belongs to `userId`
 *   and answers 1 (deleted), 0 (already gone) or -1 (another identity's).
 *   `closeAfterMs` is how long a settled caller's socket stays open, so its
 *   answer reaches the client before the close.
 */
export function createSessionRevocation({ redis, streamKey, revokeSession, closeAfterMs = 1_000, now = Date.now }) {
	const instance = randomUUID()
	/** @type {Map<string, Set<any>>} identity hash -> open sockets */
	const sockets = new Map()
	/** @type {Map<string, number>} identity hash -> forget after */
	const recent = new Map()
	let reader = null
	let running = false
	let lastId = '0-0'
	/** @type {Promise<void> | null} */
	let loop = null

	function identityOf(ws) {
		try {
			const id = ws.getUserData()?.id
			return typeof id === 'string' && id.length > 0 ? id : null
		} catch {
			return null
		}
	}

	/** @returns {{ calls: Set<string>, pending: number, closing: boolean } | undefined} */
	function slotOf(ws) {
		try { return ws.getUserData()?.[REVOKED_SLOT] } catch { return CLOSING }
	}

	function mark(ws, slot) {
		try { ws.getUserData()[REVOKED_SLOT] = slot } catch { /* closed */ }
	}

	function end(ws) {
		try { ws.end(REVOCATION_CLOSE_CODE, REVOCATION_REASON) } catch { /* already closed */ }
	}

	function remember(hash) {
		const at = now()
		for (const [key, until] of recent) {
			if (until > at) break
			recent.delete(key)
		}
		recent.delete(hash)
		recent.set(hash, at + RECENT_REVOCATION_MS)
	}

	function closeLocal(hash, caller = null) {
		remember(hash)
		const held = sockets.get(hash)
		if (!held) return 0
		let closed = 0
		// end() runs the close hook synchronously, which untracks the socket.
		for (const ws of [...held]) {
			const slot = slotOf(ws)
			if ((slot?.pending ?? 0) > 0) {
				if (ws !== caller) slot.closing = true
				continue
			}
			mark(ws, CLOSING)
			end(ws)
			closed++
		}
		return closed
	}

	function apply(fields) {
		/** @type {Record<string, string>} */
		const entry = {}
		for (let i = 0; i + 1 < fields.length; i += 2) entry[fields[i]] = fields[i + 1]
		if (entry.origin === instance || typeof entry.identity !== 'string' || !/^[0-9a-f]{32}$/.test(entry.identity)) return
		closeLocal(entry.identity)
	}

	async function read() {
		while (running) {
			try {
				const result = await reader.xread('COUNT', 100, 'BLOCK', READ_BLOCK_MS, 'STREAMS', streamKey, lastId)
				for (const [, entries] of result ?? []) {
					for (const [id, fields] of entries) {
						lastId = id
						apply(fields)
					}
				}
			} catch {
				if (running) await delay(READ_RETRY_MS)
			}
		}
	}

	return {
		/**
		 * Follow an opened socket. A socket whose identity was revoked moments
		 * ago is closed instead; returns false then.
		 */
		track(ws) {
			const id = identityOf(ws)
			if (!id) return true
			const hash = identityHash(id)
			const until = recent.get(hash)
			if (until !== undefined && until > now()) {
				mark(ws, CLOSING)
				end(ws)
				return false
			}
			let held = sockets.get(hash)
			if (!held) sockets.set(hash, (held = new Set()))
			held.add(ws)
			return true
		},

		untrack(ws) {
			const id = identityOf(ws)
			if (!id) return
			const hash = identityHash(id)
			const held = sockets.get(hash)
			if (!held) return
			held.delete(ws)
			if (held.size === 0) sockets.delete(hash)
		},

		/**
		 * Whether a socket must refuse `rpcPath` (or, without one, a subscribe
		 * or any other frame) because its identity was revoked.
		 * @param {any} ws
		 * @param {string} [rpcPath]
		 */
		refuses(ws, rpcPath) {
			const slot = slotOf(ws)
			if (slot === undefined) return false
			return rpcPath === undefined || !slot.calls.has(rpcPath)
		},

		/**
		 * Revoke the identity of `ws`: delete its session, then close every
		 * socket that carries it here and on every other replica. `ws` itself
		 * stays open and may only run `allow`. Every call is paired with
		 * `settle(ws)` once the caller's work is done, whether this throws or
		 * not. Throws RevocationError when any step fails; repeating it is safe.
		 * @param {any} ws
		 * @param {{ allow?: string[] }} [options]
		 */
		async revoke(ws, { allow = [] } = {}) {
			const userData = ws.getUserData()
			// Kept in place: a close scheduled by an earlier settle reads it.
			const slot = userData?.[REVOKED_SLOT]
			if (slot && slot !== CLOSING) {
				slot.calls = new Set(allow)
				slot.pending++
			} else {
				mark(ws, { calls: new Set(allow), pending: 1, closing: false })
			}
			const userId = userData?.id
			if (typeof userId !== 'string' || userId.length === 0) throw new RevocationError('the connection carries no identity')
			// A connection without a cookie session carries a connection-local
			// identity that nothing else can resolve; every other connection
			// must name its session, or its access cannot be revoked.
			if (userData.anonymous === true) return
			const sessionId = sessionOf(userData)
			if (!sessionId) throw new RevocationError('the connection does not name its session')
			let outcome
			let unconfirmed
			try {
				outcome = await revokeSession(sessionId, userId)
			} catch (error) {
				// Redis may have committed the deletion before the connection lost its reply.
				unconfirmed = new RevocationError('the session store did not confirm the revocation', error)
			}
			if (!unconfirmed && outcome !== 0 && outcome !== 1) throw new RevocationError('the session belongs to another identity')
			const hash = identityHash(userId)
			closeLocal(hash, ws)
			try {
				await redis.redis.xadd(streamKey, 'MAXLEN', '~', STREAM_MAX_LENGTH, '*', 'identity', hash, 'origin', instance)
			} catch (error) {
				throw new RevocationError('the other replicas could not be told', error)
			}
			if (unconfirmed) throw unconfirmed
		},

		/**
		 * End one `revoke` on `ws`. With `close`, the socket closes
		 * `closeAfterMs` later, unless another revoke on it is in flight then;
		 * that one closes it when it settles. Without, the socket stays open and
		 * may retry its allowed calls.
		 * @param {any} ws
		 * @param {{ close?: boolean }} [options]
		 */
		settle(ws, { close = false } = {}) {
			const slot = slotOf(ws)
			if (!slot || slot === CLOSING) return
			slot.pending = Math.max(0, slot.pending - 1)
			if (close) slot.closing = true
			if (!slot.closing || slot.pending > 0) return
			const timer = setTimeout(() => {
				if (slot.pending > 0) return
				mark(ws, CLOSING)
				end(ws)
			}, closeAfterMs)
			timer.unref?.()
		},

		/** Start following the stream from a minute before now. */
		start() {
			if (running) return
			running = true
			lastId = `${Math.max(0, now() - BOOT_LOOKBACK_MS)}-0`
			reader = redis.duplicate()
			reader.on?.('error', () => {})
			loop = read()
		},

		async stop() {
			running = false
			try { reader?.disconnect() } catch { /* already gone */ }
			await loop
			reader = null
			loop = null
		}
	}
}
