import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { chatRoomKey, validRoomId } from '../../src/lib/server/chat-rooms.js'

// Evaluate the real module with its imports replaced. The room index itself
// runs against real Redis in test/redis/chat-rooms.test.js; here it records
// what the handlers ask of it.
async function chatModule({ admitted = true } = {}) {
	const calls = { admits: [], pushes: [], emptied: [], published: [], direct: [] }
	class LiveError extends Error { constructor(code, message) { super(message); this.code = code } }
	const live = Object.assign((handler) => handler, {
		room: (config) => config,
		idempotent: (_options, handler) => handler
	})
	const rooms = {
		admit: async (roomId) => { calls.admits.push(roomId); return admitted },
		push: async (roomId, message) => {
			calls.pushes.push([roomId, JSON.parse(message)])
			return { admitted, evicted: [JSON.stringify({ id: 'evicted-1' })] }
		},
		empty: async (roomId) => { calls.emptied.push(roomId); return [JSON.stringify({ id: `${roomId}-1` })] },
		rooms: async () => ['general', 'random', 'private', 'e2e-room']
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
	const deps = {
		live, LiveError,
		idempotencyStore: {},
		TOPICS: { demoChatRoom: (roomId) => `demos:chat:${roomId}` },
		topicDenial: (topic) => topic === 'demos:chat:private' ? 'FORBIDDEN' : null,
		redis,
		createChatRooms: () => rooms, chatRoomKey, validRoomId
	}
	let source = readFileSync(new URL('../../src/live/demos/chat.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter((node) => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = `chatTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	let module
	try {
		module = await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${source}`).toString('base64'))
	} finally { delete globalThis[key] }
	const ctx = { user: { id: 'a1111111-1111-4111-8111-111111111111', name: 'Visitor', color: '#888888' }, publish: (...args) => calls.published.push(args) }
	return { module, calls, ctx }
}

const INVALID_ROOM_IDS = ['x'.repeat(65), 'x'.repeat(512 * 1024), '', 'a b', 'a:b', 'a/b', null, 42]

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
	assert.deepEqual(open.calls.admits, ['e2e-chat-room_1'])

	const full = await chatModule({ admitted: false })
	await assert.rejects(full.module.chat.guard(full.ctx, 'one-more-room'), { code: 'FULL' })
})

test('a message the room cap refuses publishes nothing', async () => {
	const { module, calls, ctx } = await chatModule({ admitted: false })
	await assert.rejects(module.sendMessage(ctx, 'one-more-room', 'hello'), { code: 'FULL' })
	assert.equal(calls.pushes.length, 1)
	assert.deepEqual(calls.published, [])
})

test('an admitted message is written through the room index and announced', async () => {
	const { module, calls, ctx } = await chatModule()
	const message = await module.sendMessage(ctx, 'general', ' hello ')
	assert.equal(message.text, 'hello')
	assert.deepEqual(calls.pushes.map(([roomId, written]) => [roomId, written.id]), [['general', message.id]])
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published.map(([topic, event, data]) => [topic, event, data.id]),
		[['demos:chat:general', 'deleted', 'evicted-1'], ['demos:chat:general', 'created', message.id]])
})

test('purge empties exactly the indexed rooms, each in one call, without walking the keyspace', async () => {
	const { module, calls, ctx } = await chatModule()
	assert.deepEqual(await module.purge(ctx), { rooms: 4, messages: 4 })
	assert.deepEqual(calls.emptied, ['general', 'random', 'private', 'e2e-room'])
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published.map(([topic, , data]) => [topic, data.id]),
		calls.emptied.map((roomId) => [`demos:chat:${roomId}`, `${roomId}-1`]))
})

test('members-only chat refuses the room guard before recording membership', async () => {
	const { module, calls, ctx } = await chatModule()
	await assert.rejects(module.chat.guard(ctx, 'private'), { code: 'FORBIDDEN' })
	assert.deepEqual(calls.admits, [])
})
