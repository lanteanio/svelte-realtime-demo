/**
 * Which chat rooms may exist, for /demos/chat.
 *
 * A room id names a Redis list, a pub/sub topic, a presence roster and a
 * lobby entry, and any visitor can open /demos/chat/<anything>. So a room
 * has to be admitted into one shared index before it is joined or written:
 * the index holds at most CHAT_ROOM_LIMITS.rooms rooms, the rooms the page
 * offers are always admitted, and a room leaves the index when it has been
 * idle for the same two hours after which its message list expires, or
 * when a purge empties it. Admission and the write it allows happen in one
 * script, so replicas racing for the last slot cannot both take it.
 *
 * No `$lib` imports: the Redis integration suite runs this module directly.
 */

export const CHAT_ROOM_LIMITS = Object.freeze({
	/** Rooms joined or written within the idle window, across the cluster. */
	rooms: 200,
	messagesPerRoom: 100,
	/** A room's list and its index entry expire this long after last use. */
	idleSeconds: 2 * 60 * 60
})

/** The rooms the page lists. They never count against the cap. */
export const CHAT_OFFERED_ROOMS = Object.freeze(['general', 'random', 'private'])

const ROOM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const INDEX_KEY = 'demos:chat:rooms'

/** Letters, digits, '-' and '_', 1 to 64 characters. */
export function validRoomId(roomId) {
	return typeof roomId === 'string' && ROOM_ID_RE.test(roomId)
}

export const chatRoomKey = (roomId) => `demos:chat:room:${roomId}`

// KEYS[1] index. ARGV: now (ms), idle (s), room cap, offered (1/0), room id.
const ADMIT = `
local now = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - tonumber(ARGV[2]) * 1000)
if ARGV[4] ~= '1' and not redis.call('ZSCORE', KEYS[1], ARGV[5]) and redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then
	return {0}
end
redis.call('ZADD', KEYS[1], now, ARGV[5])
redis.call('EXPIRE', KEYS[1], ARGV[2])
`

export const ADMIT_ROOM = `${ADMIT}
return {1}
`

// KEYS[2] room list. ARGV[6] message, ARGV[7] messages kept. Returns the
// messages the trim dropped, so subscribers can be told about each one.
export const PUSH_MESSAGE = `${ADMIT}
local keep = tonumber(ARGV[7])
redis.call('RPUSH', KEYS[2], ARGV[6])
local evicted = redis.call('LRANGE', KEYS[2], 0, -(keep + 1))
redis.call('LTRIM', KEYS[2], -keep, -1)
redis.call('EXPIRE', KEYS[2], ARGV[2])
return {1, evicted}
`

// KEYS: index, room list. ARGV[1] room id. Returns what it removed.
export const EMPTY_ROOM = `
local messages = redis.call('LRANGE', KEYS[2], 0, -1)
redis.call('DEL', KEYS[2])
redis.call('ZREM', KEYS[1], ARGV[1])
return messages
`

/**
 * @param {import('ioredis').Redis} client
 */
export function createChatRooms(client, limits = CHAT_ROOM_LIMITS) {
	const admitArgs = (roomId, now) => [now, limits.idleSeconds, limits.rooms, CHAT_OFFERED_ROOMS.includes(roomId) ? 1 : 0, roomId]
	return {
		/** Admit a room for a join. Resolves false when the room cap is reached. */
		async admit(roomId, now = Date.now()) {
			const [admitted] = /** @type {[number]} */ (await client.eval(ADMIT_ROOM, 1, INDEX_KEY, ...admitArgs(roomId, now)))
			return admitted === 1
		},
		/**
		 * Admit the room and append one serialized message, keeping the newest
		 * limits.messagesPerRoom. Resolves { admitted, evicted }.
		 */
		async push(roomId, message, now = Date.now()) {
			const [admitted, evicted] = /** @type {[number, string[] | undefined]} */ (await client.eval(PUSH_MESSAGE, 2,
				INDEX_KEY, chatRoomKey(roomId), ...admitArgs(roomId, now), message, limits.messagesPerRoom))
			return { admitted: admitted === 1, evicted: evicted ?? [] }
		},
		/** Delete a room's messages and its index entry; resolves the messages. */
		async empty(roomId) {
			return /** @type {string[]} */ (await client.eval(EMPTY_ROOM, 2, INDEX_KEY, chatRoomKey(roomId), roomId))
		},
		/** Every admitted room plus the offered ones, at most limits.rooms + 3. */
		async rooms() {
			const indexed = await client.zrange(INDEX_KEY, 0, -1)
			return [...new Set([...CHAT_OFFERED_ROOMS, ...indexed])]
		}
	}
}
