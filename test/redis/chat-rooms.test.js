import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { afterEach, after, test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { CHAT_ROOM_LIMITS, chatRoomKey, createChatRooms } from '../../src/lib/server/chat-rooms.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
// Two connections stand in for two replicas sharing one Redis.
const replicaA = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const replicaB = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const roomsA = createChatRooms(replicaA)
const roomsB = createChatRooms(replicaB)

// The index key is fixed, so every test starts from an empty chat.
async function clearChat() {
	const keys = [...await replicaA.keys('demos:chat:room:*'), 'demos:chat:rooms']
	await replicaA.del(...keys)
}
afterEach(clearChat)
after(async () => { await clearChat(); await Promise.all([replicaA.quit(), replicaB.quit()]) })

const message = (text = 'hello') => JSON.stringify({ id: randomUUID(), text })

test('concurrent joins of distinct rooms on two replicas cannot exceed the room cap', async () => {
	const outcomes = await Promise.all(Array.from({ length: 400 }, (_, i) => (i % 2 ? roomsA : roomsB).admit(`room-${i}`)))
	assert.equal(outcomes.filter(Boolean).length, CHAT_ROOM_LIMITS.rooms)
	assert.equal(await replicaA.zcard('demos:chat:rooms'), CHAT_ROOM_LIMITS.rooms)
})

test('concurrent first messages to distinct rooms cannot exceed the cap, and a refused one writes nothing', async () => {
	const outcomes = await Promise.all(Array.from({ length: 400 }, (_, i) => (i % 2 ? roomsA : roomsB).push(`room-${i}`, message())))
	const admitted = outcomes.flatMap(({ admitted }, i) => admitted ? [`room-${i}`] : [])
	assert.equal(admitted.length, CHAT_ROOM_LIMITS.rooms)
	const lists = await replicaA.keys('demos:chat:room:*')
	assert.deepEqual(lists.sort(), admitted.map(chatRoomKey).sort())
})

test('a full chat still admits rooms already open and the offered rooms', async () => {
	for (let i = 0; i < CHAT_ROOM_LIMITS.rooms; i++) assert.equal(await roomsA.admit(`room-${i}`), true)
	assert.equal(await roomsB.admit('one-more'), false)
	assert.equal((await roomsB.push('one-more', message())).admitted, false)
	assert.equal(await replicaA.exists(chatRoomKey('one-more')), 0)
	assert.equal((await roomsB.push('room-7', message())).admitted, true)
	for (const offered of ['general', 'random', 'private']) {
		assert.equal(await roomsB.admit(offered), true)
		assert.equal((await roomsB.push(offered, message())).admitted, true)
	}
	assert.equal((await roomsA.rooms()).length, CHAT_ROOM_LIMITS.rooms + 3)
})

test('rooms idle past the window leave the index and free their slots', async () => {
	const start = Date.now()
	for (let i = 0; i < CHAT_ROOM_LIMITS.rooms; i++) await roomsA.admit(`room-${i}`, start)
	assert.equal(await roomsA.admit('later', start + 1000), false)
	assert.equal(await roomsA.admit('later', start + CHAT_ROOM_LIMITS.idleSeconds * 1000 + 1), true)
	assert.deepEqual(await replicaA.zrange('demos:chat:rooms', 0, -1), ['later'])
})

test('a room keeps the newest messages, reports what the trim dropped, and expires with its index entry', async () => {
	const sent = Array.from({ length: CHAT_ROOM_LIMITS.messagesPerRoom + 2 }, (_, i) => message(`m${i}`))
	const dropped = []
	for (const raw of sent) dropped.push(...(await roomsA.push('room-x', raw)).evicted)
	assert.deepEqual(dropped, sent.slice(0, 2))
	assert.equal(await replicaA.llen(chatRoomKey('room-x')), CHAT_ROOM_LIMITS.messagesPerRoom)
	for (const key of [chatRoomKey('room-x'), 'demos:chat:rooms']) {
		const ttl = await replicaA.ttl(key)
		assert.ok(ttl > 0 && ttl <= CHAT_ROOM_LIMITS.idleSeconds, `${key} ttl ${ttl}`)
	}
})

test('emptying a room removes its messages and its index entry in one call', async () => {
	const raws = [message('a'), message('b')]
	for (const raw of raws) await roomsA.push('room-y', raw)
	assert.deepEqual(await roomsB.empty('room-y'), raws)
	assert.equal(await replicaA.exists(chatRoomKey('room-y')), 0)
	assert.equal(await replicaA.zscore('demos:chat:rooms', 'room-y'), null)
	assert.deepEqual(await roomsB.empty('room-y'), [])
})
