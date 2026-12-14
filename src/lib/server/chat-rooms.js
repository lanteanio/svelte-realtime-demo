import { createHash } from 'node:crypto'
import { CHAT_WRITE, CHAT_EMPTY, CHAT_PURGE_ROOMS, CHAT_TRACKED, CHAT_RENEW, CHAT_STATS, CHAT_WARM, CHAT_DETACH, CHAT_RECONCILE } from './chat-accounting.js'

const scriptHashes = new Map([CHAT_WRITE, CHAT_EMPTY, CHAT_PURGE_ROOMS, CHAT_TRACKED, CHAT_RENEW, CHAT_STATS, CHAT_WARM, CHAT_DETACH, CHAT_RECONCILE]
	.map(script => [script, createHash('sha1').update(script).digest('hex')]))

export const CHAT_ROOM_LIMITS = Object.freeze({
	rooms: 200,
	roomsPerIdentity: 8,
	roomsPerSource: 16,
	bytes: 8 * 1024 * 1024,
	bytesPerIdentity: 64 * 1024,
	bytesPerSource: 256 * 1024,
	messagesPerRoom: 100,
	idleSeconds: 2 * 60 * 60,
	purgeRooms: 4,
	purgeMessages: 8
})
export const CHAT_OFFERED_ROOMS = Object.freeze(['general', 'random', 'private'])
export class ChatIdentityRevokedError extends Error {
	constructor() { super('The chat visitor session has ended') }
}
/** @typedef {{sessionKey?: string | null, sourceDigest?: string | null, isCurrent?: () => boolean, onRefusal?: (reason: string) => void}} ChatAuthorization */
export const chatRoomKey = (roomId) => `demos:chat:room:${roomId}`
export function validRoomId(roomId) {
	return typeof roomId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(roomId)
}
function validOwner(ownerId) {
	return typeof ownerId === 'string' && ownerId.length > 0 && Buffer.byteLength(ownerId) <= 128
}
/** @param {ChatAuthorization} [authorization] */
function peerSource(authorization) {
	const source = authorization?.sourceDigest
	if (source == null) return ''
	if (!/^[0-9a-f]{64}$/.test(source)) throw new TypeError('Invalid chat network digest')
	return source
}

/** @param {import('ioredis').Redis} client @param {Partial<Record<keyof typeof CHAT_ROOM_LIMITS, number>>} [overrides] */
export function createChatRooms(client, overrides = {}) {
	const limits = { ...CHAT_ROOM_LIMITS, ...overrides }
	for (const value of Object.values(limits)) {
		if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError('Chat limits must be positive integers')
	}
	if (limits.messagesPerRoom > 100) throw new RangeError('Chat keeps at most 100 messages per room')
	const args = [limits.idleSeconds, limits.rooms, limits.roomsPerIdentity, limits.bytes, limits.bytesPerIdentity,
		limits.messagesPerRoom, limits.purgeRooms, limits.purgeMessages, limits.roomsPerSource, limits.bytesPerSource]
	/** @param {string} script @param {Array<string | number>} extra @param {ChatAuthorization} [authorization] */
	async function execute(script, extra, authorization) {
		const keys = authorization?.sessionKey ? [authorization.sessionKey] : []
		const values = [...keys, ...args, ...extra]
		function assertCurrent() {
			if (authorization?.isCurrent && authorization.isCurrent() !== true) throw new ChatIdentityRevokedError()
		}
		assertCurrent()
		try {
			return await client.evalsha(/** @type {string} */ (scriptHashes.get(script)), keys.length, ...values)
		} catch (error) {
			if (!(error instanceof Error) || !error.message.startsWith('NOSCRIPT')) throw error
			assertCurrent()
			return client.eval(script, keys.length, ...values)
		}
	}
	const run = (script, ...extra) => execute(script, extra)
	let warming
	let continuation
	async function prepare(heartbeat = false) {
		if (!warming) {
			warming = (async () => {
				// Yield between bounded Redis pages. All concurrent callers on this
				// replica share one warmup, including callers during a rolling update.
				for (let i = 0; i < 32; i++) {
					const state = await run(CHAT_WARM, heartbeat ? 'heartbeat' : '')
					if (state !== 0) return state === 1
				}
				// Continue a large initial inventory promptly even when the only
				// caller was the once-per-minute membership heartbeat.
				if (!continuation) {
					continuation = setTimeout(() => {
						continuation = undefined
						if (client.status === 'ready') void prepare(heartbeat).catch(() => {})
					}, 25)
					continuation.unref()
				}
				return false
			})().finally(() => { warming = undefined })
		}
		return warming
	}
	return {
		/** @param {string} roomId @param {string} ownerId @param {ChatAuthorization} [authorization] */
		async admit(roomId, ownerId, authorization) {
			if (!validRoomId(roomId) || !validOwner(ownerId)) return false
			const source = peerSource(authorization)
			await prepare()
			const [ok, , reason] = /** @type {[number, string[], string?]} */ (await execute(CHAT_WRITE, [roomId, ownerId, '', source], authorization))
			if (ok === -1) throw new ChatIdentityRevokedError()
			if (!ok && reason) authorization?.onRefusal?.(reason)
			return ok === 1
		},
		/** @param {string} roomId @param {string} serialized @param {string} ownerId @param {ChatAuthorization} [authorization] */
		async push(roomId, serialized, ownerId, authorization) {
			if (!validRoomId(roomId) || !validOwner(ownerId) || typeof serialized !== 'string' || !serialized.length) return { admitted: false, evicted: [] }
			const source = peerSource(authorization)
			await prepare()
			const [ok, evicted, reason] = /** @type {[number, string[], string?]} */ (await execute(CHAT_WRITE, [roomId, ownerId, serialized, source], authorization))
			if (ok === -1) throw new ChatIdentityRevokedError()
			if (!ok && reason) authorization?.onRefusal?.(reason)
			return { admitted: ok === 1, evicted }
		},
		async takePurgeRooms() {
			await run(CHAT_WARM)
			return (/** @type {string[]} */ (await run(CHAT_PURGE_ROOMS))).filter(validRoomId)
		},
		async empty(roomId) {
			if (!validRoomId(roomId)) {
				if (typeof roomId === 'string' && roomId.length > 0 && roomId.length <= 4096) {
					await run(CHAT_EMPTY, roomId)
				}
				return []
			}
			return /** @type {string[]} */ (await run(CHAT_EMPTY, roomId))
		},
		async tracked() {
			await prepare(true)
			return (/** @type {string[]} */ (await run(CHAT_TRACKED))).filter(validRoomId)
		},
		async trackedSources() {
			await prepare(true)
			return (/** @type {[string, string][]} */ (await run(CHAT_TRACKED, 'sources'))).filter(([id]) => validRoomId(id))
		},
		/** @param {string[]} roomIds @param {Map<string, string>} [sources] */
		async renew(roomIds, sources) {
			const ids = [...new Set(roomIds.filter(validRoomId))].slice(0, limits.rooms + CHAT_OFFERED_ROOMS.length)
			if (ids.length > 0) await run(CHAT_RENEW, ...ids.flatMap(id => [id, sources?.get(id) ?? '']))
		},
		async stats() {
			const [rooms, bytes, backlog, ownerRooms, fleetRooms, ownerBytes, fleetBytes, legacy, ready, lastVerified, liveRooms, legacyRooms, legacyBytes,
				sourceRooms, sourceBytes] =
				/** @type {number[]} */ (await run(CHAT_STATS))
			return { rooms, liveRooms, bytes, backlog, legacyRooms, legacyBytes, ready: ready === 1, lastVerified, rejections: { owner_rooms: ownerRooms, fleet_rooms: fleetRooms,
				owner_bytes: ownerBytes, fleet_bytes: fleetBytes, legacy_pending: legacy, source_rooms: sourceRooms, source_bytes: sourceBytes } }
		},
		async detach(ownerId) {
			if (!validOwner(ownerId)) return 0
			return Number(await run(CHAT_DETACH, '', ownerId))
		},
		async reconcile({ restart = false } = {}) {
			// A maintenance caller can request a complete pass after the last
			// older writer drains. A clean pass attests to the observed lists
			// and index at that time. A later old write is discovered on
			// subsequent access/maintenance and makes the inventory incomplete
			// until the pass following its repair is clean.
			await run(CHAT_RECONCILE, restart ? 'restart' : '')
			return prepare()
		}
	}
}
