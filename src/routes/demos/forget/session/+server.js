/**
 * DELETE /demos/forget/session - expire the identity cookie after erasure.
 *
 * Forget me runs over the WebSocket, which cannot set cookies, and deletes
 * the session the cookie names. The page then calls this so the browser
 * drops the dead bearer at once instead of on its next page load, where the
 * root layout would replace it anyway.
 *
 * Only a cookie whose session no longer exists is expired: a live session
 * dropped here would linger in the store with nothing left to revoke it.
 * When the store cannot say, nothing is expired.
 */

import { dev } from '$app/environment'
import { error } from '@sveltejs/kit'
import { sessionExists } from '$lib/server/identity-session'

export async function DELETE({ request, url, cookies }) {
	// Same defense as the demo's other cookie-backed mutations: a
	// cross-origin caller is refused before the cookie is touched.
	const origin = request.headers.get('origin')
	if (origin && origin !== url.origin) error(403, 'Cross-origin request forbidden')

	const raw = cookies.get('identity')
	let live = false
	try {
		live = typeof raw === 'string' && await sessionExists(raw)
	} catch {
		error(503, 'Session store unavailable')
	}
	if (live) error(409, 'The session is still active')
	cookies.delete('identity', { path: '/', httpOnly: true, secure: !dev, sameSite: 'lax' })
	return new Response(null, { status: 204 })
}
