// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/chat - rooms + presence + idempotent send + denials banner.
 *
 * The pitch: a focused chat surface that bundles four ideas on
 * one page.
 *
 * - live.room() declares the room as one export with two sub-streams:
 *   data (the message list) and presence (the user list). One topic
 *   pair, two reactive accessors on the client.
 * - live.idempotent({ ttl }) wraps the sendMessage RPC. A double-tap
 *   on Send or a flaky-reconnect retry with the same idempotencyKey
 *   posts the message once.
 * - The wire-level subscribe denial (configured in src/hooks.ws.js)
 *   for the `private` room surfaces as a typed FORBIDDEN error on
 *   the data stream. The client renders a banner.
 *
 * Replay is intentionally NOT wired on chat: the in-memory store
 * rehydrates on init rerun after reconnect, which is sufficient for
 * a small bounded message list. /demos/counter-resume is the showcase
 * for replay buffer + session resume.
 *
 * Storage is a cluster-shared Redis LIST per room (key:
 * demos:chat:room:{roomId}) keeping the newest 100 messages. A message
 * sent on one replica is visible to subscribers on every replica via the
 * cluster pub/sub fan-out and via the loader.
 *
 * Any visitor can open /demos/chat/<name>, and a room name becomes a
 * Redis key, a topic, a presence roster and a lobby entry. So a room is
 * admitted into a capped, shared room index ($lib/server/chat-rooms)
 * before it can be joined or written, in the same script as the write.
 * The rooms the page lists are always admitted.
 */

import { live, LiveError } from 'svelte-realtime/server'
import { createIdempotencyStore } from 'svelte-adapter-uws-extensions/redis/idempotency'
import { TOPICS } from '$lib/server/topics'
import { topicDenial } from '$lib/server/subscribe-hooks'
import { redis, breaker } from '$lib/server/redis'
import { metrics } from '$lib/server/metrics'
import { chatRoomKey, createChatRooms, validRoomId } from '$lib/server/chat-rooms'

// Each room list expires two hours after its last message (the room index
// uses the same window). The demo-purge cron (src/live/_purge.js) is the
// primary reaper; the expiry is defense in depth so an abandoned room
// self-expires even if that cron ever regresses - LTRIM caps size, not age,
// which is exactly how weeks-old chat accumulated in prod.

let rooms = null
function chatRooms() {
	rooms ??= createChatRooms(redis.redis)
	return rooms
}

function requireRoomId(roomId) {
	if (!validRoomId(roomId)) throw new LiveError('VALIDATION', 'Room names use letters, digits, - and _, up to 64 characters')
}

function roomsFull() {
	return new LiveError('FULL', 'Too many chat rooms are open right now')
}

/**
 * Cluster-shared idempotency store so a Send-button double-tap that
 * retries on a different replica still posts the message exactly once.
 */
const idempotencyStore = createIdempotencyStore(redis, {
	keyPrefix: 'demos:chat:idemp:',
	ttl: 30,
	acquireTtl: 30,
	breaker,
	metrics
})

async function loadMessages(roomId) {
	const raws = await redis.redis.lrange(chatRoomKey(roomId), 0, -1)
	const out = []
	for (const raw of raws) {
		try { out.push(JSON.parse(raw)) } catch { /* skip corrupt */ }
	}
	return out
}

/**
 * Admit the room and append the message in one script, which also
 * returns any messages the trim dropped, so subscribers see a 'deleted'
 * event per evicted id rather than a silent disappearance.
 */
async function pushMessage(roomId, msg, ctx) {
	const { admitted, evicted } = await chatRooms().push(roomId, JSON.stringify(msg))
	if (!admitted) throw roomsFull()
	for (const evictedRaw of evicted) {
		try {
			const dropped = JSON.parse(evictedRaw)
			ctx.publish(TOPICS.demoChatRoom(roomId), 'deleted', { id: dropped.id })
		} catch { /* corrupt entry already evicted */ }
	}
}

export const chat = live.room({
	topic: (ctx, roomId) => TOPICS.demoChatRoom(roomId),
	init: async (ctx, roomId) => loadMessages(roomId),
	meta: (roomId) => ({
		label: roomId === 'private' ? 'Private' : roomId === 'random' ? 'Random' : 'General',
		description: roomId === 'private' ? 'Members-only.' : roomId === 'random' ? 'Unscripted conversation.' : 'The shared lobby.'
	}),
	enumerable: true,
	// Runs before the subscribe, the presence join and the lobby entry, so a
	// room that is not admitted never gets any of them.
	guard: async (ctx, roomId) => {
		requireRoomId(roomId)
		if (!(await chatRooms().admit(roomId))) throw roomsFull()
	},
	presence: (ctx) => ({ name: ctx.user.name, color: ctx.user.color })
})

/**
 * Wipe every room's message log. The room index bounds the walk (the
 * capped admitted rooms plus the offered ones), and each room is read,
 * deleted and dropped from the index in one script, so a 'deleted' goes
 * out for exactly the messages that were removed. Idempotency cache keys
 * for sendMessage retries are NOT touched; their 30s TTL handles itself.
 */
export async function purge(ctx) {
	const roomIds = await chatRooms().rooms()
	let messageCount = 0
	let emptied = 0
	for (const roomId of roomIds) {
		const raws = await chatRooms().empty(roomId)
		if (raws.length > 0) emptied++
		for (const raw of raws) {
			try {
				const msg = JSON.parse(raw)
				ctx.publish(TOPICS.demoChatRoom(roomId), 'deleted', { id: msg.id })
				messageCount++
			} catch { /* corrupt entry already gone */ }
		}
	}
	return { rooms: emptied, messages: messageCount }
}

export const sendMessage = live.idempotent(
	{ ttl: 30, store: idempotencyStore },
	async (ctx, roomId, text) => {
		// A room the subscribe gate keeps a visitor out of takes no messages
		// from them either.
		const denial = topicDenial(TOPICS.demoChatRoom(roomId), ctx.user)
		if (denial) throw new LiveError(denial, 'Members only')
		requireRoomId(roomId)
		const trimmed = String(text ?? '').trim().slice(0, 500)
		if (!trimmed) return null
		const msg = {
			id: crypto.randomUUID(),
			userId: ctx.user.id,
			name: ctx.user.name,
			color: ctx.user.color,
			text: trimmed,
			ts: Date.now()
		}
		await pushMessage(roomId, msg, ctx)
		ctx.publish(TOPICS.demoChatRoom(roomId), 'created', msg)
		return msg
	}
)
