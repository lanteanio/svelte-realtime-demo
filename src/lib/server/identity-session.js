/**
 * Server-side session store for the identity cookie.
 *
 * The cookie carries only an opaque 128-bit base64url session-id. The
 * actual identity (id, name, color, org) lives in Redis under
 * `identity-session:<id>` as a hash. This is the canonical "cookie = key
 * into a server-side store" pattern; the cookie itself is unforgeable in
 * the meaningful sense (the only way to forge an identity is to guess a
 * 128-bit random id, which is computationally infeasible).
 *
 * Compared to the prior HMAC-signed-payload form this gives us:
 *
 *   - Trivial revocation: `DEL identity-session:<id>` invalidates one
 *     user. The HMAC pattern had no per-user revocation - any cookie
 *     signed with the still-current secret stayed valid.
 *   - Trivial mutation: `HSET identity-session:<id> org globex` flips
 *     a field server-side. No re-sign, no replica sync.
 *   - No long-lived shared secret to leak, rotate, or distribute across
 *     replicas. Compromise of the Redis access path is a separate (and
 *     bigger) failure mode that the HMAC pattern did not defend against
 *     anyway.
 *
 * New sessions start in a 5-minute probation window until a returning
 * request or WebSocket upgrade presents the cookie. Active sessions
 * advance through one-hour, one-day and 30-day sliding expiry stages.
 * The cookie can retain its id for up to 30 days.
 *
 * @module identity-session
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { redis } from '$lib/server/redis'
import { sessionBreaker } from '$lib/server/redis-breakers'
import { generateIdentity } from '$lib/names'
import { boundedIntEnv } from '$lib/server/env-int'
import { isDemoTenant } from '$lib/server/tenants'
import { isDemoOrg } from '$lib/server/orgs'
import {
	CREATE_SESSION,
	REFRESH_SESSION,
	REVOKE_SESSION,
	SESSION_CAPACITY,
	SESSION_ISSUANCE_PER_MINUTE,
	SESSION_MAX_TTL_SEC,
	SESSION_PROBATION_TTL_SEC,
	SESSION_SOURCE_CAPACITY,
	SESSION_SOURCE_PER_MINUTE,
	SESSION_SOURCE_UNCONFIRMED_CAPACITY,
	SESSION_UNCONFIRMED_CAPACITY,
	UPDATE_SESSION_FIELD
} from '$lib/server/session-admission'
import { sourceDigest, anonymousRpcIdentity, attachSourceDigest } from './rpc-budget-key.js'
import { createSessionRevocation } from '$lib/server/session-revocation'

export const SESSION_COOKIE_MAX_AGE = SESSION_MAX_TTL_SEC
const KEY_PREFIX = 'identity-session:'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/i
// 22 chars base64url = 16 bytes = 128 bits. Matches what randomBytes(16).toString('base64url') emits.
const SESSION_ID_RE = /^[A-Za-z0-9_-]{22}$/
const DEFAULT_REDIS_TIMEOUT_MS = 1000
const REDIS_TIMEOUT_MS = boundedIntEnv(process.env.REDIS_SESSION_TIMEOUT_MS, { min: 50, max: 10_000, fallback: DEFAULT_REDIS_TIMEOUT_MS })

/**
 * Session persistence has an independent failure domain from realtime Redis.
 * A burst of new/legacy identities may temporarily degrade cookie persistence,
 * but must not open the breaker used by presence, cursors, pub/sub, and leader
 * election. createSession already has a safe ephemeral-identity fallback.
 */
/**
 * Bound session-store work behind its own recovery-capable breaker. A Redis
 * outage or identity burst must degrade persistence, never hold SSR open or
 * disable unrelated realtime infrastructure.
 */
async function withSessionStore(operation) {
	sessionBreaker.guard()
	let timer
	try {
		const timeout = new Promise((_, reject) => {
			timer = setTimeout(() => {
				const err = Object.assign(new Error('Redis session operation timed out'), { code: 'REDIS_SESSION_TIMEOUT' })
				reject(err)
			}, REDIS_TIMEOUT_MS)
			if (timer.unref) timer.unref()
		})
		const result = await Promise.race([operation(redis.redis), timeout])
		sessionBreaker.success()
		return result
	} catch (err) {
		sessionBreaker.failure(err)
		throw err
	} finally {
		clearTimeout(timer)
	}
}

export { fullKey as identitySessionKey }

function fullKey(sessionId) {
	return redis.key(KEY_PREFIX + sessionId)
}

function newSessionId() {
	return randomBytes(16).toString('base64url')
}

/** Strict-validate a Redis hash payload into the identity shape the app expects. */
function validate(hash) {
	if (!hash || typeof hash !== 'object') return null
	if (typeof hash.id !== 'string' || !UUID_RE.test(hash.id)) return null
	if (typeof hash.name !== 'string' || hash.name.length < 1 || hash.name.length > 40) return null
	if (typeof hash.color !== 'string' || !HEX_COLOR_RE.test(hash.color)) return null
	const org = isDemoOrg(hash.org) ? hash.org : null
	// Optional strict-isolation tenant (set only from /demos/tenants). The
	// realtime tenant resolver reads this; null keeps the connection on the
	// unscoped single-tenant fast path. The demo reuses the two fictional
	// companies as tenants.
	const tenant = isDemoTenant(hash.tenant) ? hash.tenant : null
	return { id: hash.id, name: hash.name, color: hash.color, org, tenant }
}

/**
 * Look up an existing session by id. Refreshes the TTL on a hit so active
 * sessions roll their expiry forward. Returns null for a definitive miss or invalid id.
 * A store failure propagates so callers preserve a potentially live bearer.
 *
 * @param {string | undefined | null} sessionId
 * @returns {Promise<{ id: string, name: string, color: string, org: string | null, tenant: string | null } | null>}
 */
const SRC_SLOTS_PREFIX = 'identity-session-src-slots:'
const SRC_UNCONFIRMED_PREFIX = 'identity-session-src-unconfirmed:'

export async function lookupSession(sessionId) {
	if (!sessionId || typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return null
	const values = await withSessionStore((client) => client.eval(
		REFRESH_SESSION, 3,
		fullKey(sessionId), redis.key('identity-session-slots'), redis.key('identity-session-unconfirmed'),
		sessionId, SESSION_CAPACITY, redis.key(SRC_SLOTS_PREFIX), redis.key(SRC_UNCONFIRMED_PREFIX), SESSION_SOURCE_CAPACITY
	))
	const hash = Object.fromEntries(Array.from({ length: values.length / 2 }, (_, i) => [values[i * 2], values[i * 2 + 1]]))
	if (!hash || Object.keys(hash).length === 0) return null
	const identity = validate(hash)
	if (!identity) return null
	return identity
}

/**
 * Create a connection-local identity without touching the session store.
 *
 * `overrides` carries display-profile hints, including legacy cookie
 * values. Identity IDs are always generated on the server; profile
 * hints cannot select another visitor's identity.
 *
 * @param {{ name?: string, color?: string, org?: string } | null} [overrides]
 * @returns {{ id: string, name: string, color: string, org: string, tenant: null }}
 */
export function createEphemeralIdentity(overrides) {
	const generated = generateIdentity()
	const id = randomUUID()
	const name = overrides?.name ?? generated.name
	const color = overrides?.color ?? generated.color
	const org = isDemoOrg(overrides?.org) ? overrides.org : 'acme'
	return { id, name, color, org, tenant: null }
}

function digestPeer(address) {
	return withSessionStore(client => sourceDigest(client, redis.key('identity-source-secret'), address))
}

/** Attach the peer source digest to an upgraded socket identity. */
export async function attachPeerSource(identity, address) {
	const digest = await digestPeer(address)
	return attachSourceDigest(identity, digest)
}

/** A socket without a session never creates one. Refuse ambiguous source admission. */
export async function createAnonymousSocket(profile, address) {
	try {
		const digest = await digestPeer(address)
		return anonymousRpcIdentity(createEphemeralIdentity(profile), digest)
	} catch { return false }
}

/**
 * Persist a fresh identity for an HTTP response that can issue its cookie.
 * @param {string} [address] - peer address resolved by the adapter
 * @param {{ name?: string, color?: string, org?: string } | null} [overrides]
 * @returns {Promise<{ sessionId: string | null, identity: { id: string, name: string, color: string, org: string, tenant: null } }>}
 */
export async function createSession(overrides, address = '') {
	const identity = createEphemeralIdentity(overrides)
	const { id, name, color, org } = identity
	const sessionId = newSessionId()
	// tenant is never seeded at creation; it exists only after an explicit
	// opt-in from /demos/tenants (updateSessionField). Fresh identities are
	// unscoped.
	try {
		const digest = await digestPeer(address)
		const admitted = await withSessionStore((client) => client.eval(
			CREATE_SESSION, 8,
			fullKey(sessionId), redis.key('identity-session-slots'), redis.key('identity-session-issuance'),
			redis.key('identity-session-sources'), redis.key('identity-session-results'),
			redis.key('identity-session-unconfirmed'), redis.key(SRC_SLOTS_PREFIX + digest), redis.key(SRC_UNCONFIRMED_PREFIX + digest),
			SESSION_CAPACITY, SESSION_ISSUANCE_PER_MINUTE, SESSION_PROBATION_TTL_SEC, sessionId, id, name, color, org,
			digest, SESSION_SOURCE_PER_MINUTE, SESSION_UNCONFIRMED_CAPACITY, SESSION_SOURCE_UNCONFIRMED_CAPACITY, SESSION_SOURCE_CAPACITY
		))
		if (admitted !== 1) return { sessionId: null, identity }
	} catch {
		// Redis breaker tripped - return the identity anyway so the page
		// can still render. The session will not persist; the next request
		// will mint another identity, without access to the previous one's
		// visitor-scoped state.
		return { sessionId: null, identity }
	}
	return { sessionId, identity }
}

/**
 * Mutate a single field on an existing session. Returns true on success,
 * false if the session does not exist or Redis is unreachable.
 *
 * @param {string} sessionId
 * @param {string} field
 * @param {string} value
 * @returns {Promise<boolean>}
 */
export async function updateSessionField(sessionId, field, value) {
	if (!sessionId || !SESSION_ID_RE.test(sessionId)) return false
	try {
		const key = fullKey(sessionId)
		// One atomic script refuses to resurrect an expired session, applies
		// the mutation, confirms probation, and refreshes the sliding TTL.
		const updated = await withSessionStore((client) => client.eval(
			UPDATE_SESSION_FIELD, 3,
			key, redis.key('identity-session-slots'), redis.key('identity-session-unconfirmed'),
			field, value, sessionId, SESSION_CAPACITY,
			redis.key(SRC_SLOTS_PREFIX), redis.key(SRC_UNCONFIRMED_PREFIX), SESSION_SOURCE_CAPACITY
		))
		return updated === 1
	} catch {
		return false
	}
}

/**
 * Whether a session exists, without refreshing it. A store failure propagates.
 *
 * @param {string} sessionId
 * @returns {Promise<boolean>}
 */
export async function sessionExists(sessionId) {
	if (!SESSION_ID_RE.test(sessionId)) return false
	return (await withSessionStore((client) => client.exists(fullKey(sessionId)))) === 1
}

/**
 * Delete a session and release its capacity slot, only when it holds
 * `userId`. Answers 1 (deleted), 0 (already gone) or -1 (another identity's
 * session, left alone); throws when the store does not answer.
 *
 * @param {string} sessionId
 * @param {string} userId
 * @returns {Promise<number>}
 */
export async function revokeSession(sessionId, userId) {
	if (!SESSION_ID_RE.test(sessionId)) return -1
	return Number(await withSessionStore((client) => client.eval(
		REVOKE_SESSION, 3,
		fullKey(sessionId), redis.key('identity-session-slots'), redis.key('identity-session-unconfirmed'),
		userId, sessionId, redis.key(SRC_SLOTS_PREFIX), redis.key(SRC_UNCONFIRMED_PREFIX)
	)))
}

/**
 * The app's identity revocation: sessions in this store, sockets on every
 * replica. hooks.ws.js tracks sockets and runs the stream reader.
 */
export const sessionRevocation = createSessionRevocation({
	redis,
	streamKey: redis.key('identity-revocations'),
	revokeSession
})

/**
 * Read display-profile hints from a legacy plain-JSON identity cookie.
 * Its ID is untrusted and is never migrated. Callers must mint a fresh
 * identity while preserving the visitor's displayed name and color.
 *
 * @param {string | undefined | null} raw
 * @returns {{ name: string, color: string, org: string } | null}
 */
export function tryParseLegacyJsonCookie(raw) {
	if (!raw || typeof raw !== 'string') return null
	// Legacy cookies are JSON; new session-ids match SESSION_ID_RE. The
	// session-id form does not start with `{`, so cheap shape check first.
	if (raw[0] !== '{') return null
	try {
		const obj = JSON.parse(raw)
		if (!obj || typeof obj !== 'object') return null
		if (typeof obj.id !== 'string' || !UUID_RE.test(obj.id)) return null
		if (typeof obj.name !== 'string' || obj.name.length < 1 || obj.name.length > 40) return null
		if (typeof obj.color !== 'string' || !HEX_COLOR_RE.test(obj.color)) return null
		const org = isDemoOrg(obj.org) ? obj.org : 'acme'
		return { name: obj.name, color: obj.color, org }
	} catch {
		return null
	}
}

/** True if the cookie value looks like a session-id (vs legacy JSON or garbage). */
export function looksLikeSessionId(raw) {
	return typeof raw === 'string' && SESSION_ID_RE.test(raw)
}
