/**
 * Layout server load - runs on every page request.
 *
 * Manages the user's identity via a session cookie. The cookie carries
 * only a 128-bit opaque session-id; the identity itself lives in Redis
 * under `identity-session:<id>`. See $lib/server/identity-session for
 * the storage contract.
 *
 * The cookie is httpOnly: browsers attach it to both page requests and the
 * WebSocket upgrade automatically, and no client-side code needs to read the
 * session bearer token.
 */

import { dev } from '$app/environment'
import {
	lookupSession,
	createSession,
	createEphemeralIdentity,
	tryParseLegacyJsonCookie,
	SESSION_COOKIE_MAX_AGE
} from '$lib/server/identity-session'
import { fieldPerformanceEnabled } from '$lib/server/field-performance'

const COOKIE_OPTS = {
	path: '/',
	httpOnly: true,
	secure: !dev,
	sameSite: 'lax',
	maxAge: SESSION_COOKIE_MAX_AGE
}

export async function load({ cookies, getClientAddress }) {
	const fieldPerformance = fieldPerformanceEnabled()
	const raw = cookies.get('identity')

	// Fast path: cookie holds a valid session-id and the session exists.
	try {
		const existing = await lookupSession(raw)
		if (existing) return { identity: existing, temporaryIdentity: false, fieldPerformance }
	} catch {
		// Render during a store outage without overwriting a visitor's bearer.
		return { identity: createEphemeralIdentity(), temporaryIdentity: true, fieldPerformance }
	}

	// Legacy cookies supply display-profile hints only. Mint a fresh
	// server-owned identity, then use its opaque session on later requests.
	const legacy = tryParseLegacyJsonCookie(raw)
	let address = ''
	try { address = getClientAddress() } catch { /* use the shared unknown-source allowance */ }
	const { sessionId, identity } = await createSession(legacy, address)
	if (sessionId) cookies.set('identity', sessionId, COOKIE_OPTS)
	return { identity, temporaryIdentity: !sessionId, fieldPerformance }
}
