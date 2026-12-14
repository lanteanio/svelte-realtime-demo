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
 * Replay is intentionally NOT wired on chat: the bounded Redis list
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

import { live, LiveError, publish } from 'svelte-realtime/server'
import { chatIdempotency as idempotencyStore } from '$lib/server/demo-idempotency'
import { TOPICS } from '$lib/server/topics'
import { DEMO_TENANTS, publishToEveryScope } from '$lib/server/tenants'
import { topicDenial } from '$lib/server/subscribe-hooks'
import { recordChatPurge } from '$lib/server/chat-metrics'
import { redis } from '$lib/server/redis'
import { identitySessionKey, sessionRevocation } from '$lib/server/identity-session'
import { sourceDigestOf } from '$lib/server/rpc-budget-key'
import { sessionOf } from '$lib/server/session-revocation'
import { ChatIdentityRevokedError, chatRoomKey, createChatRooms, validRoomId } from '$lib/server/chat-rooms'

// Each room list keeps up to 100 messages and expires two hours after its last
// message. A room's network can keep its lease alive through subscriptions.
// The demo-purge cron (src/live/_purge.js) trims bounded batches (up to 8
// messages from each of 4 dirty rooms per tick) while leaving occupied room
// reservations intact; busy rooms retain their newest 100 messages until idle
// expiry or later purge ticks drain them.

let rooms = null
function chatRooms() {
	rooms ??= createChatRooms(redis.redis)
	return rooms
}

function requireRoomId(roomId) {
	if (!validRoomId(roomId)) throw new LiveError('VALIDATION', 'Room names use letters, digits, - and _, up to 64 characters')
}

function requireRoomCapacity(admitted) {
	if (!admitted) throw new LiveError('FULL', 'The chat room or message allowance is full')
}

function chatPrincipal(ctx) {
	const visitor = ctx.ws?.getUserData?.()
	const session = sessionOf(visitor)
	const source = sourceDigestOf(visitor)
	if (!ctx.user?.id || (!session && (visitor?.anonymous !== true || !source))) {
		throw new ChatIdentityRevokedError()
	}
	if (!source) throw new Error('Chat network credential unavailable')
	return {
		ownerId: session ? ctx.user.id : `anon:${source}`,
		authorization: {
			sessionKey: session && identitySessionKey(session),
			sourceDigest: source,
			isCurrent: () => !sessionRevocation.refuses(ctx.ws),
			onRefusal(reason) {
				if (reason === 'legacy_pending') throw new LiveError('CHAT_CHECKING', 'Chat storage limits are being checked. Try again shortly.')
			}
		}
	}
}

function throwChatStorageError(error) {
	if (error instanceof LiveError && error.code === 'CHAT_CHECKING') throw error
	if (error instanceof ChatIdentityRevokedError) throw new LiveError('UNAUTHENTICATED', 'Your session has ended')
	throw new LiveError('UNAVAILABLE', 'Chat storage is temporarily unavailable')
}

async function loadMessages(roomId) {
	const raws = await redis.redis.lrange(chatRoomKey(roomId), -100, -1)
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
	let result
	try {
		const { ownerId, authorization } = chatPrincipal(ctx)
		result = await chatRooms().push(roomId, JSON.stringify(msg), ownerId, authorization)
	} catch (error) { throwChatStorageError(error) }
	const { admitted, evicted } = result
	requireRoomCapacity(admitted)
	publishRemovedMessages(ctx, roomId, evicted)
}

// All admitted scopes load the same stored room list, so retirements and new
// messages go out across every scope.
function publishRemovedMessages(ctx, roomId, rows) {
	if (!rows.length || !validRoomId(roomId)) return 0
	const topic = TOPICS.demoChatRoom(roomId)
	// A scoped RPC's ctx.publish would send the bare copy back to its own
	// tenant. The framework's server publish uses the configured cluster bus.
	const audiences = [{ publish }, ...DEMO_TENANTS.map(tenantId => ctx.tenant(tenantId))]
	let messages = 0
	let failed = 0
	for (const raw of rows) {
		let message
		try { message = JSON.parse(raw) } catch { continue }
		if (typeof message?.id !== 'string') continue
		messages++
		for (const audience of audiences) {
			try { audience.publish(topic, 'deleted', { id: message.id }) }
			catch { failed++ }
		}
	}
	if (failed) console.warn('[chat] message removal delivery failed', { failed })
	return messages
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
		if (topicDenial(TOPICS.demoChatRoom(roomId), ctx.user)) throw new LiveError('FORBIDDEN', 'Members only')
		let admitted
		try {
			const { ownerId, authorization } = chatPrincipal(ctx)
			admitted = await chatRooms().admit(roomId, ownerId, authorization)
		} catch (error) { throwChatStorageError(error) }
		requireRoomCapacity(admitted)
	},
	presence: (ctx) => ({ name: ctx.user.name, color: ctx.user.color })
})

/**
 * Remove a bounded batch of old messages on each scheduled tick. Occupied
 * rooms keep their admission reservations. The store also expires idle data.
 */
export async function purge(ctx) {
	const started = performance.now()
	try {
		const roomIds = await chatRooms().takePurgeRooms()
		let messageCount = 0
		let emptied = 0
		for (const roomId of roomIds) {
			const raws = await chatRooms().empty(roomId)
			if (!validRoomId(roomId)) continue
			if (raws.length > 0) emptied++
			messageCount += publishRemovedMessages(ctx, roomId, raws)
		}
		return { rooms: emptied, messages: messageCount }
	} finally {
		recordChatPurge((performance.now() - started) / 1000)
	}
}

export const sendMessage = live.idempotent(
	{ ttl: 30, store: idempotencyStore },
	async (ctx, roomId, text) => {
		// A room the subscribe gate keeps a visitor out of takes no messages
		// from them either.
		// Older route arguments could wrap a room in a one-element array. Preserve
		// its privacy denial without interpolating arbitrary input into a topic.
		const candidate = Array.isArray(roomId) && roomId.length === 1 ? roomId[0] : roomId
		if (typeof candidate === 'string' && candidate.length <= 64 && topicDenial(TOPICS.demoChatRoom(candidate), ctx.user)) {
			throw new LiveError('FORBIDDEN', 'Members only')
		}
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
		publishToEveryScope(ctx, TOPICS.demoChatRoom(roomId), 'created', msg)
		return msg
	}
)
