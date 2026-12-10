// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/forget - right to erasure (live.forget).
 *
 * The pitch: leave traces across the framework's surfaces plus an
 * app-owned Redis log, then press "Forget me". Each live.forget call
 * purges the framework's per-user state for one scope - push registry +
 * sessions, presence rosters, its rate-limit buckets, idempotency cached
 * results, webhook dead-letter entries - resets this process's
 * aggregates under their erasure policy, and resolves only after the
 * durable store's purgeUser confirms (a store failure rejects with
 * FORGET_STORE_FAILED so an incomplete erasure can be retried). The
 * per-surface removal counts render as the erasure audit.
 *
 * App-owned storage is the app's half of the erasure: live.forget
 * cannot know about this demo's Redis keys, so forgetMe erases them
 * itself. Any real app has the same split - the framework purges what
 * the framework stored, the app purges its own rows.
 *
 * Contract: Forget me erases the identity, not one tenant's view of it.
 * The session ends on every replica first, so the identity can never
 * return under any tenant; its demo traces and framework state are then
 * erased in every scope (no tenant, and each demo tenant), whichever
 * tenant the calling session carries. The page lists what the cascade
 * erases and what stays, with how long it stays.
 *
 * Security notes:
 *  - forgetMe erases the CALLER (ctx.user.id, never a wire-supplied
 *    id). live.forget is a server action that performs no authz of its
 *    own; a real app would additionally gate an admin path with its
 *    own "may this user be erased" check before passing a foreign id.
 *  - The onForget audit hook receives a HASHED userId, so the audit
 *    log stays PII-free.
 *  - The result is constant-shape (ok is always true on completion);
 *    if it were re-exposed to untrusted callers, a 0-vs-N rowsAffected
 *    must be mapped away or it becomes a user-existence oracle. Here
 *    the caller only ever learns about their own account, so the
 *    counts are safe to show.
 *
 * The composed durable forget store (registry / presence / cursor /
 * rate-limit / replay / idempotency / dead-letter) is wired app-wide
 * via configureForget in src/hooks.ws.js.
 *
 * The trace budget and absolute one-hour lifetime apply across all replicas.
 */

import { live, LiveError } from 'svelte-realtime/server'
import { redis } from '$lib/server/redis'
import { forgetDraftIdempotency } from '$lib/server/forget-demo'
import { forgetBoardCapacityOwner } from '$lib/server/db'
import { eraseIdentity } from '$lib/server/forget-cascade'
import { aggregateGenerations } from '$lib/server/aggregate-generations'
import { TRACE_SOURCE_FULL, traceLogKey } from '$lib/server/forget-traces'
import { eraseVisitorTraces as eraseTraceLog, recordTraceRefusal, traceStore, warmTraceStorage } from '$lib/server/forget-trace-metrics'
import { sessionOf } from '$lib/server/session-revocation'
import { identitySessionKey, sessionRevocation } from '$lib/server/identity-session'
import { sourceDigestOf } from '$lib/server/rpc-budget-key'
import { createChatRooms } from '$lib/server/chat-rooms'
import { forgetCouponHolder } from '$lib/server/flash-coupons'
import { forgetSeller } from '$lib/server/auction-lots'
import { forgetRoundContributor } from '$lib/server/privacy-round'
import { DEMO_TENANTS } from '$lib/server/tenants'

const FORGET_RPC = 'demos/forget/forgetMe'

/** Every scope a session can carry: no tenant, then each demo tenant. */
const FORGET_SCOPES = [null, ...DEMO_TENANTS]

/**
 * The app-owned families keyed by the visitor's id, each erased whole. Rows
 * the visitor left inside shared collections have no index by id; the page
 * names them with how long they stay.
 * @type {Array<[string, (userId: string) => Promise<number>]>}
 */
const APP_FAMILIES = [
	['boardCapacityOwner', forgetBoardCapacityOwner],
	['appDemoLog', (userId) => eraseTraceLog(redis.redis, userId)],
	['chatBudgetOwner', (userId) => createChatRooms(redis.redis).detach(userId)],
	['flashCouponHolder', (userId) => forgetCouponHolder(redis.redis, userId)],
	['auctionSeller', (userId) => forgetSeller(redis.redis, userId)],
	['privacyRound', (userId) => forgetRoundContributor(redis.redis, userId, Date.now())]
]

/** PII-free by contract: the hook receives a hashed id. */
function onForget({ userIdHash, tenantId, rowsAffected }) {
	console.log('[demos:forget] erasure', { userIdHash, tenantId, rowsAffected })
}

// A tab can outlive its socket, and a reconnect can carry another visitor than
// the one the page shows. Each RPC refuses before it writes, counts or erases
// anything, and says which of those it did not do.
function requireSubject(ctx, expectedIdentity, notDone) {
	if (expectedIdentity !== undefined && expectedIdentity !== ctx.user.id) {
		throw new LiveError('IDENTITY_CHANGED', `This connection now belongs to a different visitor, so ${notDone}`)
	}
}

/**
 * Idempotency trace: a cached RPC result keyed by the calling user
 * (server-derived key - no client envelope needed). The cached entry
 * lives in the idempotency cache until ttl and is exactly the kind of
 * per-user row live.forget purges via its per-user reverse index.
 */
export const saveDraft = live.idempotent(
	{
		keyFrom: (ctx, expectedIdentity) => {
			requireSubject(ctx, expectedIdentity, 'nothing was written.')
			return `demos:forget:draft:${ctx.user.id}`
		},
		ttl: 300,
		store: forgetDraftIdempotency
	},
	async (ctx) => ({ savedAt: Date.now(), by: ctx.user.id })
)

/**
 * Write a small burst of app-owned traces: three entries in a Redis
 * list keyed by the calling identity (not by tenant). Together with the surfaces the app
 * already populates for every visitor (global presence from the WS
 * hooks, the push registration from the layout) and the saveDraft
 * idempotency entry the page triggers alongside, this is the "data
 * about you" that Forget me erases.
 */
export const leaveTraces = live(async (ctx, expectedIdentity) => {
	requireSubject(ctx, expectedIdentity, 'nothing was written.')
	const now = Date.now()
	const entries = ['visited the gallery', 'opened a board', 'submitted a form'].map((action, i) => ({
		id: crypto.randomUUID(),
		action,
		ts: now + i
	}))
	const visitor = ctx.ws.getUserData()
	const sid = sessionOf(visitor)
	if (!sid && visitor.anonymous !== true) throw new LiveError('UNAUTHENTICATED', 'Your session has ended.')
	// Cookie-less identities live on just this socket. Queue the write on
	// this process's Redis connection before yielding to a concurrent erasure.
	if (sessionRevocation.refuses(ctx.ws, 'demos/forget/leaveTraces')) throw new LiveError('UNAUTHENTICATED', 'Your session has ended.')
	const { status, total } = await traceStore.append(ctx.user.id, sid && identitySessionKey(sid), entries, sourceDigestOf(visitor) ?? undefined)
	if (status === -2) throw new LiveError('UNAUTHENTICATED', 'Your session has ended.')
	if (status === -1) {
		warmTraceStorage()
		throw new LiveError('TRACE_BUSY', 'Trace storage is preparing. Try again shortly.')
	}
	if (status === 0) {
		recordTraceRefusal()
		throw new LiveError('FULL', 'Your trace log or shared trace storage is full. Existing traces expire within an hour.')
	}
	if (status === TRACE_SOURCE_FULL) {
		recordTraceRefusal()
		throw new LiveError('SOURCE_FULL', 'Your network address has used its share of trace logs. Existing traces expire within an hour.')
	}
	return { ok: true, added: entries.length, total }
})

/**
 * App-side audit: what can the app itself count? Only its own storage
 * (the demo log list, the identity's total whatever tenant the session
 * carries). Framework-internal surfaces are deliberately not enumerable
 * from app code - the authoritative audit is the surfaces map returned
 * by live.forget itself.
 */
export const auditTraces = live(async (ctx, expectedIdentity) => {
	requireSubject(ctx, expectedIdentity, 'nothing was counted.')
	const appLog = await redis.redis.llen(traceLogKey(ctx.user.id))
	return { appLog }
})

// Pin the visitor acknowledged on this socket, including a cookie-less socket
// whose connection-local identity differs from the HTTP rendering identity.
export const erasureSubject = live((ctx) => ({ id: ctx.user.id, name: ctx.user.name, color: ctx.user.color }))

/**
 * Erase the calling user.
 *
 * Revoke the caller's session before erasing its data. Other replicas consume
 * the revocation asynchronously. A failure may follow a committed revocation.
 *
 * Then the app-owned families and the framework cascade, once per scope
 * (eraseIdentity). live.forget resolves only after the durable store
 * confirms. Any part that fails leaves the erasure retryable: the answer
 * is FORGET_INCOMPLETE with what was erased and what is left, and this
 * socket stays open for the retry. The returned surfaces map carries the
 * app-owned counts next to the framework's, so the page's audit table
 * shows both halves.
 */
// One erasure token per Forget me. A retry from the same socket finishes the
// same erasure, so it reuses the token instead of resetting the aggregates again.
const erasureTokens = new WeakMap()

export const forgetMe = live(async (ctx, expectedIdentity) => {
	// The caller can only erase ctx.user, and only the visitor the page shows.
	requireSubject(ctx, expectedIdentity, 'nothing was erased.')
	const socket = ctx.ws
	let erased = false
	try {
		try {
			await sessionRevocation.revoke(socket, { allow: [FORGET_RPC] })
		} catch {
			throw new LiveError('FORGET_INCOMPLETE', 'The session store or another replica did not confirm revocation. Erasure is incomplete. Retry from this connection.')
		}
		let aggregateErasure = erasureTokens.get(socket)
		if (!aggregateErasure) {
			try {
				aggregateErasure = await aggregateGenerations.issueErasure()
			} catch {
				throw new LiveError('FORGET_INCOMPLETE', 'The aggregate store did not issue an erasure token. Erasure is incomplete. Retry from this connection.')
			}
			erasureTokens.set(socket, aggregateErasure)
		}
		// The replica serving this RPC erases its own in-memory state and the
		// shared stores. A plain call is refused on a cluster.
		const result = await eraseIdentity(ctx.user.id, {
			families: APP_FAMILIES,
			scopes: FORGET_SCOPES,
			forget: (userId, tenantId) => live.forget(userId, { tenantId, scope: 'worker', aggregateErasure, onForget })
		})
		erased = true
		return result
	} finally {
		// After an erasure the socket closes once the result is on its way; a
		// failed one leaves it open to retry, still refusing everything else.
		sessionRevocation.settle(socket, { close: erased })
	}
})
