// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/flags - live feature flags via live.flag.
 *
 * Two server-controlled flags, each a thin wrapper over a
 * merge-'set' stream:
 *
 *  - banner: a promo banner with { enabled, text }.
 *  - dark-launch: a gradual rollout with { enabled, rolloutPct }.
 *
 * `.set(value)` updates the public flag. Each change also reaches both
 * tenant scopes. A shared replay buffer keeps the latest value available
 * when a new visitor connects to any replica.
 *
 * The setFlag RPC validates the flag name against an allowlist and
 * the value against a per-flag schema before calling `.set`. Everyone
 * may flip the flags because this is a demo; a real app gates the
 * operator surface behind admin auth (e.g. `if (!ctx.user.isAdmin)
 * throw new LiveError('FORBIDDEN', ...)`).
 */

import { randomUUID } from 'node:crypto'
import { live, LiveError } from 'svelte-realtime/server'
import { TOPICS } from '$lib/server/topics'
import { DEMO_TENANTS } from '$lib/server/tenants'

const BANNER_DEFAULT = { enabled: false, text: 'Welcome to the winter sale' }
const DARK_LAUNCH_DEFAULT = { enabled: false, rolloutPct: 0 }

export const banner = live.flag(TOPICS.demoFlagsBanner, BANNER_DEFAULT)
export const darkLaunch = live.flag(TOPICS.demoFlagsDarkLaunch, DARK_LAUNCH_DEFAULT)

/**
 * Per-flag value schemas. Each validator either returns the
 * normalized value or throws LiveError('VALIDATION', ...). Keyed by
 * the wire-facing flag name; doubles as the allowlist.
 */
const FLAGS = {
	banner: {
		flag: banner,
		topic: TOPICS.demoFlagsBanner,
		validate(value) {
			if (!value || typeof value !== 'object') {
				throw new LiveError('VALIDATION', 'banner value must be an object')
			}
			if (typeof value.enabled !== 'boolean') {
				throw new LiveError('VALIDATION', 'banner.enabled must be a boolean')
			}
			const text = String(value.text ?? '').trim().slice(0, 120)
			if (!text) throw new LiveError('VALIDATION', 'banner.text required')
			return { enabled: value.enabled, text }
		}
	},
	'dark-launch': {
		flag: darkLaunch,
		topic: TOPICS.demoFlagsDarkLaunch,
		validate(value) {
			if (!value || typeof value !== 'object') {
				throw new LiveError('VALIDATION', 'dark-launch value must be an object')
			}
			if (typeof value.enabled !== 'boolean') {
				throw new LiveError('VALIDATION', 'dark-launch.enabled must be a boolean')
			}
			const pct = Number(value.rolloutPct)
			if (!Number.isInteger(pct) || pct < 0 || pct > 100) {
				throw new LiveError('VALIDATION', 'dark-launch.rolloutPct must be an integer 0-100')
			}
			return { enabled: value.enabled, rolloutPct: pct }
		}
	}
}

function publishFlag({ flag, topic }, value) {
	flag.set(value)
	for (const id of DEMO_TENANTS) live.tenant(id).publish(topic, 'set', value, { seq: false })
}

/**
 * Flip a flag. Name is checked against the allowlist, the value
 * against that flag's schema, then `.set(value)` pushes the new value
 * to every subscriber on every replica. Demo-open: a real app would
 * gate this behind admin auth.
 */
export const setFlag = live(async (ctx, name, value) => {
	if (typeof name !== 'string' || !Object.hasOwn(FLAGS, name)) throw new LiveError('VALIDATION', 'Unknown flag')
	const entry = FLAGS[name]
	const clean = entry.validate(value)
	const changeId = randomUUID()
	publishFlag(entry, { ...clean, changedBy: ctx.user?.name ?? null, changeId })
	return { name, value: clean, changeId }
})

/**
 * Reset every flag to its declared default. Purge-style surface for
 * the demo-content purge orchestrator; also exported directly so
 * other server code can restore the demo's baseline.
 */
export async function resetFlags() {
	publishFlag(FLAGS.banner, BANNER_DEFAULT)
	publishFlag(FLAGS['dark-launch'], DARK_LAUNCH_DEFAULT)
	return { flags: Object.keys(FLAGS).length }
}

/**
 * Purge hook: same signature as the other demos' purge exports. Flags
 * hold no user-typed content beyond the banner text, so purging is
 * just a reset to defaults in every gallery scope.
 */
export async function purge() {
	return resetFlags()
}
