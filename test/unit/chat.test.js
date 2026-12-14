import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { getPlatform, setCronPlatform } from 'svelte-realtime/server'
import { DEMO_TENANTS, publishToEveryScope } from '../../src/lib/server/tenants.js'
import { ChatIdentityRevokedError, chatRoomKey, validRoomId } from '../../src/lib/server/chat-rooms.js'
import { anonymousRpcIdentity, attachSourceDigest, sourceDigestOf } from '../../src/lib/server/rpc-budget-key.js'

// Evaluate the real module with its imports replaced. The room index itself
// runs against real Redis in test/redis/chat-rooms.test.js; here it records
// what the handlers ask of it.
async function chatModule({ admitted = true, unavailable = false, tenantId = null, failedRemovalScope = undefined, session = null, source = 'a'.repeat(64), purgeRooms = ['general', 'random', 'private', 'e2e-room'] } = {}) {
	const calls = { admits: [], pushes: [], emptied: [], published: [], direct: [] }
	class LiveError extends Error { constructor(code, message) { super(message); this.code = code } }
	const live = Object.assign((handler) => handler, {
		room: (config) => config,
		idempotent: (_options, handler) => handler
	})
	const rooms = {
		admit: async (roomId, ownerId, auth) => { calls.admits.push([roomId, ownerId, auth]); if (unavailable) throw new Error('test store offline'); return admitted },
		push: async (roomId, message, ownerId, auth) => {
			calls.pushes.push([roomId, JSON.parse(message), ownerId, auth])
			return { admitted, evicted: [JSON.stringify({ id: 'evicted-1', text: 'old message body', userId: 'old-author' })] }
		},
		empty: async (roomId) => { calls.emptied.push(roomId); return [JSON.stringify({ id: `${roomId}-1` })] },
		takePurgeRooms: async () => purgeRooms
	}
	// Direct commands only exist so that code bypassing the room index still
	// runs and fails on its outcome rather than here. The keyspace holds far
	// more rooms than were admitted, the way room churn leaves it.
	const record = (name) => async (...args) => { calls.direct.push([name, ...args]); return name === 'lrange' ? [] : 1 }
	const redis = {
		redis: {
			scan: async () => { calls.direct.push(['scan']); return ['0', Array.from({ length: 1000 }, (_, i) => `demos:chat:room:churn-${i}`)] },
			lrange: record('lrange'), del: record('del'),
			multi: () => {
				const chain = new Proxy({}, {
					get: (_target, name) => name === 'exec'
						? async () => [[null, 1], [null, []], [null, 'OK'], [null, 1]]
						: (...args) => { calls.direct.push([name, ...args]); return chain }
				})
				return chain
			}
		}
	}
	function publishFor(scope) {
		return (topic, event, data) => {
			if (scope === failedRemovalScope && event === 'deleted') throw new Error('test delivery unavailable')
			calls.published.push([scope, topic, event, data])
		}
	}
	const deps = {
		live, LiveError, DEMO_TENANTS, publishToEveryScope, publish: publishFor(null),
		idempotencyStore: {}, recordChatPurge() {},
		TOPICS: { demoChatRoom: (roomId) => `demos:chat:${roomId}` },
		topicDenial: (topic) => topic === 'demos:chat:private' ? 'FORBIDDEN' : null,
		redis,
		createChatRooms: () => rooms, chatRoomKey, validRoomId, ChatIdentityRevokedError,
		sourceDigestOf,
		sessionOf: () => session, identitySessionKey: value => value, sessionRevocation: { refuses: () => false }
	}
	let sourceCode = readFileSync(new URL('../../src/live/demos/chat.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(sourceCode))).body.filter((node) => node.type === 'ImportDeclaration').reverse()) {
		sourceCode = sourceCode.slice(0, item.start) + sourceCode.slice(item.end)
	}
	const key = `chatTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	let module
	try {
		module = await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${sourceCode}`).toString('base64'))
	} finally { delete globalThis[key] }
	const userData = session
		? attachSourceDigest({ id: 'a1111111-1111-4111-8111-111111111111', anonymous: false }, source)
		: (source ? anonymousRpcIdentity({ id: 'a1111111-1111-4111-8111-111111111111' }, source) : { id: 'a1111111-1111-4111-8111-111111111111', anonymous: true })
	const ctx = { ws: { getUserData: () => userData }, user: { id: 'a1111111-1111-4111-8111-111111111111', name: 'Visitor', color: '#888888' }, tenantId, publish: publishFor(tenantId), tenant: id => ({ publish: publishFor(id) }) }
	return { module, calls, ctx, publishFor }
}

const INVALID_ROOM_IDS = ['x'.repeat(65), 'x'.repeat(512 * 1024), '', 'a b', 'a:b', 'a/b', 'bad"id', 'bad\\id', 'bad\nid', 'bad\rid', 'bad\x00id', 'bad\uD800id', null, 42]

test('a message to a malformed room id is refused before any write', async () => {
	for (const roomId of INVALID_ROOM_IDS) {
		const { module, calls, ctx } = await chatModule()
		await assert.rejects(module.sendMessage(ctx, roomId, 'hello'), { code: 'VALIDATION' })
		// Counts only: a recorded call would carry the 512 KiB id into the diff.
		assert.deepEqual([calls.pushes.length, calls.direct.length, calls.published.length], [0, 0, 0])
	}
})

test('the room guard refuses malformed ids and rooms past the cap before a join', async () => {
	const open = await chatModule()
	assert.equal(typeof open.module.chat.guard, 'function')
	for (const roomId of INVALID_ROOM_IDS) {
		await assert.rejects(open.module.chat.guard(open.ctx, roomId), { code: 'VALIDATION' })
	}
	assert.deepEqual(open.calls.admits, [])
	await open.module.chat.guard(open.ctx, 'e2e-chat-room_1')
	assert.deepEqual(open.calls.admits.map(([roomId]) => roomId), ['e2e-chat-room_1'])

	const full = await chatModule({ admitted: false })
	await assert.rejects(full.module.chat.guard(full.ctx, 'one-more-room'), { code: 'FULL' })
})

test('a message the room cap refuses publishes nothing', async () => {
	const { module, calls, ctx } = await chatModule({ admitted: false })
	await assert.rejects(module.sendMessage(ctx, 'one-more-room', 'hello'), { code: 'FULL' })
	assert.equal(calls.pushes.length, 1)
	assert.deepEqual(calls.published, [])
})

test('a scoped writer retires shared IDs and announces its new message in all audiences', async (t) => {
	const previousPlatform = getPlatform()
	t.after(() => setCronPlatform(/** @type {any} */ (previousPlatform)))
	const { module, calls, ctx, publishFor } = await chatModule({ tenantId: 'acme' })
	setCronPlatform(/** @type {any} */ ({ publish: publishFor(null) }))
	const message = await module.sendMessage(ctx, 'general', ' hello ')
	assert.equal(message.text, 'hello')
	assert.deepEqual(calls.pushes.map(([roomId, written]) => [roomId, written.id]), [['general', message.id]])
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published, [
		...[null, 'acme', 'globex'].map(scope => [scope, 'demos:chat:general', 'deleted', { id: 'evicted-1' }]),
		...[null, 'acme', 'globex'].map(scope => [scope, 'demos:chat:general', 'created', message])
	])
})

test('one failed retirement delivery is counted and the other audiences still receive the deletion', async (t) => {
	const previousPlatform = getPlatform()
	t.after(() => setCronPlatform(/** @type {any} */ (previousPlatform)))
	const warning = t.mock.method(console, 'warn', () => {})
	const { module, calls, ctx, publishFor } = await chatModule({ tenantId: 'acme', failedRemovalScope: 'acme' })
	setCronPlatform(/** @type {any} */ ({ publish: publishFor(null) }))
	const next = await module.sendMessage(ctx, 'general', 'next')
	assert.deepEqual(calls.published, [
		[null, 'demos:chat:general', 'deleted', { id: 'evicted-1' }],
		['globex', 'demos:chat:general', 'deleted', { id: 'evicted-1' }],
		[null, 'demos:chat:general', 'created', next],
		['acme', 'demos:chat:general', 'created', next],
		['globex', 'demos:chat:general', 'created', next]
	])
	assert.deepEqual(warning.mock.calls.map(call => call.arguments), [
		['[chat] message removal delivery failed', { failed: 1 }]
	])
})

test('purge empties the rooms returned by takePurgeRooms, publishing removals to every scope without scanning keys', async () => {
	const { module, calls, ctx } = await chatModule()
	assert.deepEqual(await module.purge(ctx), { rooms: 4, messages: 4 })
	assert.deepEqual(calls.emptied, ['general', 'random', 'private', 'e2e-room'])
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published, calls.emptied.flatMap(roomId =>
		[null, 'acme', 'globex'].map(scope => [scope, `demos:chat:${roomId}`, 'deleted', { id: `${roomId}-1` }])
	))
})

test('purge never publishes to an invalid stored room name', async () => {
	const badIds = ['bad"room', 'bad\\room', 'bad\nroom', 'bad\x00room']
	const { module, calls, ctx } = await chatModule({ purgeRooms: [...badIds, 'general'] })
	assert.deepEqual(await module.purge(ctx), { rooms: 1, messages: 1 })
	assert.deepEqual(calls.emptied, [...badIds, 'general'])
	assert.deepEqual(calls.published, [null, 'acme', 'globex'].map(scope => [scope, 'demos:chat:general', 'deleted', { id: 'general-1' }]))
})

test('a storage outage reports service availability on an ordinary public room', async () => {
	const { module, ctx } = await chatModule({ unavailable: true })
	await assert.rejects(module.chat.guard(ctx, 'general'), { code: 'UNAVAILABLE' })
})


test('a session-backed visitor without a usable session cannot recreate a chat budget', async () => {
	const { module, ctx, calls } = await chatModule()
	ctx.ws.getUserData = () => ({ anonymous: false })
	await assert.rejects(module.chat.guard(ctx, 'general'), { code: 'UNAUTHENTICATED' })
	await assert.rejects(module.sendMessage(ctx, 'general', 'hello'), { code: 'UNAUTHENTICATED' })
	assert.deepEqual([calls.admits, calls.pushes, calls.published], [[], [], []])
})

test('members-only chat refuses the room guard before recording membership', async () => {
	const { module, calls, ctx } = await chatModule()
	await assert.rejects(module.chat.guard(ctx, 'private'), { code: 'FORBIDDEN' })
	assert.deepEqual(calls.admits, [])
})

test('anonymous sockets key chat budgets by source digest while cookie-backed sessions keep their visitor id', async () => {
	const sourceA = '1'.repeat(64)
	const sourceB = '2'.repeat(64)
	const { module, calls, ctx } = await chatModule({ source: sourceA })
	await module.chat.guard(ctx, 'room-a')
	await module.sendMessage({ ...ctx, user: { ...ctx.user, id: 'b2222222-2222-4222-8222-222222222222' } }, 'room-a', 'hi')
	assert.equal(calls.admits[0][1], `anon:${sourceA}`)
	assert.equal(calls.admits[0][2].sessionKey, null)
	assert.equal(calls.admits[0][2].sourceDigest, sourceA)
	assert.equal(calls.pushes[0][2], `anon:${sourceA}`)
	assert.equal(calls.pushes[0][3].sessionKey, null)
	assert.equal(calls.pushes[0][3].sourceDigest, sourceA)

	const other = await chatModule({ source: sourceB })
	await other.module.chat.guard(other.ctx, 'room-b')
	assert.equal(other.calls.admits[0][1], `anon:${sourceB}`)
	assert.notEqual(other.calls.admits[0][1], calls.admits[0][1])

	const missingSource = await chatModule({ source: null })
	await assert.rejects(missingSource.module.chat.guard(missingSource.ctx, 'room-c'), { code: 'UNAUTHENTICATED' })
	await assert.rejects(missingSource.module.sendMessage(missingSource.ctx, 'room-c', 'hi'), { code: 'UNAUTHENTICATED' })
	assert.deepEqual([missingSource.calls.admits, missingSource.calls.pushes], [[], []])

	const identified = await chatModule({ session: 'sess-123', source: sourceA })
	await identified.module.chat.guard(identified.ctx, 'room-d')
	await identified.module.sendMessage(identified.ctx, 'room-d', 'hello')
	assert.equal(identified.calls.admits[0][1], identified.ctx.user.id)
	assert.equal(identified.calls.admits[0][2].sessionKey, 'sess-123')
	assert.equal(identified.calls.admits[0][2].sourceDigest, sourceA)
	assert.equal(identified.calls.pushes[0][2], identified.ctx.user.id)
	assert.equal(identified.calls.pushes[0][3].sessionKey, 'sess-123')
	assert.equal(identified.calls.pushes[0][3].sourceDigest, sourceA)

	const unresolved = await chatModule({ session: 'sess-456', source: null })
	await assert.rejects(unresolved.module.chat.guard(unresolved.ctx, 'room-e'), { code: 'UNAVAILABLE' })
	await assert.rejects(unresolved.module.sendMessage(unresolved.ctx, 'room-e', 'hi'), { code: 'UNAVAILABLE' })
	assert.deepEqual([unresolved.calls.admits, unresolved.calls.pushes], [[], []])
})
