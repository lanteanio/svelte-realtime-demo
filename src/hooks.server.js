/**
 * SvelteKit server-side hooks.
 *
 * handleError: catches unhandled errors during SSR and API routes.
 *
 * Database migrations are an explicit pre-traffic deployment step. Runtime
 * startup only ensures well-known application data exists (like the stress
 * test board used by the E2E suite), and the request hook awaits that work.
 */

import { ensureBoard } from '$lib/server/db'
import { STRESS_BOARD_TITLE } from '$lib/board-title'
import { live } from 'svelte-realtime/server'
import * as env from '$app/env/private'
import { deploymentHosts, isAcceptableHost } from '$lib/server/origin-policy'
import { redactClientIp, sanitizeLogValue, summarizeLogError } from '$lib/server/log-sanitize'

/**
 * Every hostname this deployment answers to, read once at startup. Empty for
 * a checkout that declares none, which leaves the Host check inert so a fresh
 * clone serves normally with no configuration.
 */
const acceptedHosts = deploymentHosts(env)

// Dev-mode safety net: warn once if a stream subscribes to a topic and
// no events arrive within 30 seconds. Catches "I forgot ctx.publish"
// and "the SQL trigger never fired" classes of bug at the framework
// level. Production-stripped via NODE_ENV gate inside the helper.
live.silentTopicWarning({ thresholdMs: 30_000 })

let applicationReady = null
let applicationInitialized = false

function initializeApplicationData() {
	if (!applicationReady) {
		const pending = ensureBoard({ title: STRESS_BOARD_TITLE, slug: 'stress-me-out' })
			.then((value) => {
				applicationInitialized = true
				return value
			})
			.catch((error) => {
				// A dependency outage must fail this request, not poison the worker
				// forever with a cached rejected promise. The next request retries.
				if (applicationReady === pending) applicationReady = null
				throw error
			})
		applicationReady = pending
	}
	return applicationReady
}

export async function handle({ event, resolve }) {
	// Liveness (/healthz) and readiness (/readyz) report process and dependency
	// health directly and must answer even when Postgres is down; gating them
	// here would turn a structured 503 into an opaque 500.
	const pathname = event.url.pathname
	if (
		pathname === '/healthz' || pathname.startsWith('/healthz/')
		|| pathname === '/readyz' || pathname.startsWith('/readyz/')
	) {
		return resolve(event)
	}
	const hostHeader = event.request.headers.get('host')
	if (!isAcceptableHost(hostHeader, acceptedHosts)) {
		console.warn(
			`[host-check] refused host=${sanitizeLogValue(hostHeader)}` +
			` path=${sanitizeLogValue(pathname)} ip=${redactClientIp(event.getClientAddress())}`
		)
		return new Response('Bad Request', { status: 400, headers: { 'content-type': 'text/plain' } })
	}
	// Steady state: the one-time init promise is already resolved, so skip the
	// await entirely. If the schema migration was skipped or Postgres is
	// unavailable, fail closed instead of serving a partially initialized app.
	if (!applicationInitialized) {
		await initializeApplicationData()
	}
	const response = await resolve(event)
	// Direct-TLS baseline security headers. Only the framing directive is set
	// for CSP because pages rely on inline Svelte/Tailwind/chart assets; the
	// remaining headers harden MIME sniffing, referrer leakage, feature access,
	// and HTTPS transport without affecting HTTP localhost development.
	response.headers.set('content-security-policy', "frame-ancestors 'self'")
	response.headers.set('x-content-type-options', 'nosniff')
	response.headers.set('referrer-policy', 'strict-origin-when-cross-origin')
	response.headers.set('permissions-policy', 'camera=(), microphone=(), geolocation=()')
	if (event.url.protocol === 'https:' || (typeof env.ORIGIN === 'string' && env.ORIGIN.startsWith('https://'))) {
		response.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains')
	}
	return response
}

export function handleError({ error }) {
	console.error('[handleError]', summarizeLogError(error))
}
