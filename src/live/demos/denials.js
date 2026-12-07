// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/denials - subscribe-denied banner with org switcher.
 *
 * Two "orgs" - Acme and Globex. Each has its own audit-log stream on
 * topic `audit:{orgSlug}`. The user's identity carries `org` (set in
 * the cookie at upgrade); a subscribe to any `audit:<slug>` other than
 * that org, a slug that names no org included, returns FORBIDDEN from
 * the subscribe gate in src/hooks.ws.js, stream subscribes included.
 *
 * Switching orgs goes through the SvelteKit endpoint at
 * src/routes/api/demos/set-org/+server.js, which rewrites the cookie
 * and the page reloads so the next WS handshake picks up the new org.
 *
 * Storage: cluster-shared Redis LIST per org. The page renders the
 * gate behavior (FORBIDDEN banner) as the headline demo; the log
 * contents are secondary. A one-shot SETNX-guarded seed inserts
 * representative entries on first boot across the cluster so the
 * demo isn't empty on a fresh checkout. The "Append" RPC asks the same
 * predicate as the subscribe gate (topicDenial), so nobody appends to a
 * log they may not read.
 */

import { live, LiveError } from 'svelte-realtime/server'
import { TOPICS } from '$lib/server/topics'
import { DEMO_ORGS, isDemoOrg } from '$lib/server/orgs'
import { topicDenial } from '$lib/server/subscribe-hooks'
import { publishToEveryScope } from '$lib/server/tenants'
import { redis } from '$lib/server/redis'

const MAX_ENTRIES = 200
const SEEDED_KEY = 'demos:denials:seeded'
const auditKey = (orgSlug) => `demos:denials:audit:${orgSlug}`

const SEED_DATA = {
	acme: ['Onboarded user', 'Updated billing', 'Reviewed Q3 forecast', 'Approved expense'],
	globex: ['Cogs sprocket recalibrated', 'Inventory audit', 'Quarterly fire drill']
}

async function seedIfNeeded() {
	try {
		const ok = await redis.redis.set(SEEDED_KEY, '1', 'NX', 'EX', 3600)
		if (ok !== 'OK') return
		const now = Date.now()
		const pipeline = redis.redis.multi()
		for (const [orgSlug, actions] of Object.entries(SEED_DATA)) {
			pipeline.del(auditKey(orgSlug))
			for (let i = 0; i < actions.length; i++) {
				const entry = {
					id: crypto.randomUUID(),
					ts: now - (actions.length - i) * 60_000,
					actor: `${orgSlug}-bot`,
					action: actions[i]
				}
				pipeline.rpush(auditKey(orgSlug), JSON.stringify(entry))
			}
		}
		await pipeline.exec()
	} catch {
		// Best-effort - a Redis blip during boot defers seeding to the
		// next worker.
	}
}
seedIfNeeded()

async function getLog(orgSlug) {
	const raws = await redis.redis.lrange(auditKey(orgSlug), 0, -1)
	const out = []
	for (const raw of raws) {
		try { out.push(JSON.parse(raw)) } catch { /* skip corrupt */ }
	}
	return out
}

/**
 * RPUSH appends newest-last; LTRIM bounds the list at MAX_ENTRIES.
 * No 'deleted' publish on overflow eviction here - the audit log is
 * append-only from the user's perspective and the eviction is silent
 * (matches the original Map+shift semantics).
 */
async function pushEntry(orgSlug, entry) {
	const pipeline = redis.redis.multi()
	pipeline.rpush(auditKey(orgSlug), JSON.stringify(entry))
	pipeline.ltrim(auditKey(orgSlug), -MAX_ENTRIES, -1)
	await pipeline.exec()
}

/**
 * Wipe every org's audit log. Seeds are NOT restored so the next purge
 * cycle does not republish them; subsequent fresh visitors see an empty
 * log, which still demonstrates the access gate (the FORBIDDEN banner
 * is what the demo is actually selling).
 */
export async function purge(ctx) {
	const counts = {}
	for (const orgSlug of DEMO_ORGS) {
		const raws = await redis.redis.lrange(auditKey(orgSlug), 0, -1)
		await redis.redis.del(auditKey(orgSlug))
		counts[orgSlug] = raws.length
		for (const raw of raws) {
			try {
				const entry = JSON.parse(raw)
				publishToEveryScope(ctx, TOPICS.demoAuditLog(orgSlug), 'deleted', { id: entry.id })
			} catch { /* corrupt entry already gone */ }
		}
	}
	return counts
}

function requireAuditAccess(ctx, orgSlug) {
	if (!ctx.user?.org) throw new LiveError('UNAUTHENTICATED', 'No org set')
	if (!isDemoOrg(orgSlug)) throw new LiveError('FORBIDDEN', 'Unknown organization')
	if (topicDenial(TOPICS.demoAuditLog(orgSlug), ctx.user)) throw new LiveError('FORBIDDEN', `Not a ${orgSlug} employee`)
}

export const auditLog = live.stream(
	(ctx, orgSlug) => TOPICS.demoAuditLog(orgSlug),
	async (ctx, orgSlug) => {
		requireAuditAccess(ctx, orgSlug)
		return getLog(orgSlug)
	},
	{ merge: 'crud', key: 'id' }
)

export const myOrg = live(async (ctx) => ({ org: ctx.user?.org ?? null, name: ctx.user?.name ?? null }))

export const appendEntry = live(async (ctx, orgSlug, action) => {
	requireAuditAccess(ctx, orgSlug)
	const trimmed = String(action ?? '').trim().slice(0, 200)
	if (!trimmed) throw new LiveError('VALIDATION', 'Action required')
	const entry = {
		id: crypto.randomUUID(),
		ts: Date.now(),
		actor: ctx.user.name,
		action: trimmed
	}
	await pushEntry(orgSlug, entry)
	publishToEveryScope(ctx, TOPICS.demoAuditLog(orgSlug), 'created', entry)
	return entry
})
