import { isDemoOrg } from './orgs.js'

/**
 * The adapter subscribe hooks realtime() builds around the app's gates.
 *
 * The gates run only inside these hooks. A svelte-realtime that predates
 * them returns neither, and an adapter without subscribe hooks admits
 * every subscribe, so a missing hook stops the server at startup instead
 * of serving with the gates gone.
 *
 * @param {{ subscribe?: unknown, subscribeBatch?: unknown } | null | undefined} config
 * @returns {{ subscribe: Function, subscribeBatch: Function }}
 */
export function requireSubscribeHooks(config) {
	const subscribe = config?.subscribe
	const subscribeBatch = config?.subscribeBatch
	if (typeof subscribe !== 'function' || typeof subscribeBatch !== 'function') {
		throw new Error(
			'svelte-realtime returned no subscribe hooks for the app gates, so every subscribe would be admitted. ' +
			'Install the locked dependencies (npm ci) or update svelte-realtime to 0.6.0-next.92 or later.'
		)
	}
	return { subscribe, subscribeBatch }
}

const MEMBERS_ONLY_CHAT_RE = /^demos:chat:private(:presence)?$/
const AUDIT_PREFIX = 'audit:'

/**
 * The app's topic gate: a denial reason, or null when `user` may read
 * `topic`.
 *
 * - The members-only chat room (data and presence) is denied to everyone.
 * - Every `audit:<slug>` is denied unless <slug> is the session's org, one
 *   of the demo orgs; a slug that names no org is denied to everyone.
 *
 * `topic` is the logical topic, never the `@t/<tenant>/` wire form: the
 * subscribe hooks realtime() returns strip the connection's own tenant
 * before the gate runs, and RPCs name topics through TOPICS, which is
 * logical too. `user` is the server-side session identity. Pure, so a
 * write into a gated store can ask the same question as the subscribe.
 *
 * A topic that still starts with `@t/` after the hooks stripped the
 * connection's tenant was nested inside another tenant's namespace by
 * the client. Nothing the app publishes lives there, and tenancy is never
 * taken from topic text, so it is refused.
 *
 * @param {unknown} topic
 * @param {{ org?: unknown, [field: string]: unknown } | null | undefined} user
 * @returns {'FORBIDDEN' | null}
 */
export function topicDenial(topic, user) {
	if (typeof topic !== 'string' || topic.startsWith('@t/')) return 'FORBIDDEN'
	if (MEMBERS_ONLY_CHAT_RE.test(topic)) return 'FORBIDDEN'
	if (topic.startsWith(AUDIT_PREFIX)) {
		const org = user?.org
		if (!isDemoOrg(org) || topic.slice(AUDIT_PREFIX.length) !== org) return 'FORBIDDEN'
	}
	return null
}
