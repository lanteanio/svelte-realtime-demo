// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/lobbies - room enumeration + ownership + share codes.
 *
 * The pitch: a lobby browser with zero bookkeeping. A table becomes
 * visible the moment its first subscriber arrives (meta resolved once,
 * count live), the first joiner holds the owner role with deterministic
 * succession, and each table's share code comes from shortCodes() -
 * unguessable, reversible, no lookup table.
 *
 * The code secret has a checked-in fallback ON PURPOSE: codes are share
 * handles, not authorization (the framework README's own framing - "a
 * code is a hard-to-guess handle, not proof of authorization"). Access to
 * tables stays public; the room guard validates only the table id format
 * while the secret pins code stability across replicas and restarts. Set
 * ROOMS_CODE_SECRET to rotate independently.
 *
 * Messages are intentionally ephemeral (init returns []): the table feed
 * demonstrates room fan-out and owner gating. See /demos/chat for a
 * bounded Redis-backed message list.
 */

import { live, shortCodes, LiveError } from 'svelte-realtime/server'
import * as env from '$app/env/private'
import { TOPICS } from '$lib/server/topics'

const codes = shortCodes({
	secret: env.ROOMS_CODE_SECRET || 'demo-lobbies-code-secret',
	length: 6
})

const MESSAGE_MAX = 140
const MAX_OPEN_TABLES = 64

const TABLE_ID_RE = /^(?:0|[1-9]\d{0,10})$/

/** @type {Map<string, Set<string>>} */
const activeTables = new Map()

function tableScopeKey(tenantId, id) {
	return `${tenantId ?? ''}:${id}`
}

function tableKeyFromTopic(topic) {
	if (typeof topic !== 'string') return null
	const tenantMatch = /^@t\/([^/]+)\//.exec(topic)
	const tenantId = tenantMatch ? tenantMatch[1] : ''
	const idx = topic.lastIndexOf(':')
	if (idx < 0) return null
	return `${tenantId}:${topic.slice(idx + 1)}`
}

function validTableId(id) {
	if (typeof id !== 'string' || !TABLE_ID_RE.test(id)) return false
	const n = Number(id)
	return Number.isSafeInteger(n) && n >= 0 && n < codes.space
}

function requireTableId(id) {
	if (!validTableId(id)) {
		throw new LiveError('VALIDATION', 'Table number must be a valid non-negative integer')
	}
}

/**
 * Table ids are validated as canonical integers in [0, codes.space) by the
 * room guard; keep the range check here so direct helper calls stay safe.
 */
function codeFor(id) {
	const n = Number(id)
	return Number.isInteger(n) && n >= 0 && n < codes.space ? codes.encode(n) : null
}

export const lobby = live.room({
	topic: (ctx, id) => TOPICS.demoLobbiesRoom(id),
	topicArgs: 1,
	// Validate the table id in guard rather than inside topic so replay pattern
	// inference stays intact on the room's owner sub-stream. Bound new open
	// tables so random table-id floods cannot grow the enumerable directory
	// unboundedly.
	guard: (ctx, id) => {
		requireTableId(id)
		const key = tableScopeKey(ctx?.tenantId, id)
		if (!activeTables.has(key) && activeTables.size >= MAX_OPEN_TABLES) {
			throw new LiveError('FULL', 'Too many open lobby tables right now. Join an existing table or try again shortly.')
		}
	},
	onJoin: (ctx, id) => {
		if (!ctx?.ws || !ctx?.user?.id) return
		const key = tableScopeKey(ctx.tenantId, id)
		let members = activeTables.get(key)
		if (!members) {
			members = new Set()
			activeTables.set(key, members)
		}
		members.add(ctx.user.id)
	},
	onLeave: (ctx, topic) => {
		const key = tableKeyFromTopic(topic)
		if (!key) return
		const members = activeTables.get(key)
		if (!members) return
		const userId = ctx?.user?.id
		if (userId) members.delete(userId)
		else members.clear()
		if (members.size === 0) activeTables.delete(key)
	},
	init: async () => [],
	// meta is resolved once when the table opens (first subscriber) and is
	// the room's display card in the rooms() lobby browser. Pure and
	// JSON-serializable, as the cluster roster requires.
	meta: (id) => ({ name: `Table ${id}`, code: codeFor(id), cap: 8 }),
	enumerable: true,
	owner: true,
	ownerOnly: ['closeTable'],
	presence: (ctx) => ({ name: ctx.user.name, color: ctx.user.color }),
	actions: {
		say: (ctx, id, text) => {
			const trimmed = String(text ?? '').trim().slice(0, MESSAGE_MAX)
			if (!trimmed) throw new LiveError('VALIDATION', 'Message required')
			ctx.publish('created', {
				id: crypto.randomUUID(),
				text: trimmed,
				by: ctx.user.name,
				color: ctx.user.color,
				at: Date.now()
			})
		},
		// Owner-gated via ownerOnly: any other caller is rejected with
		// FORBIDDEN before this runs (and an ownerless room rejects too -
		// fail closed). 'refreshed' replaces the crud list wholesale, so
		// every member's feed clears at once.
		closeTable: (ctx, id) => {
			ctx.publish('refreshed', [])
		}
	}
})

/**
 * Server-side code resolution: decode() needs the secret, so the client
 * cannot resolve codes locally. decode is total over well-formed codes -
 * a made-up code may still decode to SOME table id. That is fine here
 * because a code is a share handle, not authorization; an app with a
 * store would validate the decoded id against it.
 */
export const resolveCode = live(async (ctx, code) => {
	const id = codes.decode(String(code ?? '').trim())
	return id === null ? null : String(id)
})
