import assert from 'node:assert/strict'
import { afterEach, after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { CHAT_ROOM_LIMITS, CHAT_OFFERED_ROOMS, ChatIdentityRevokedError, chatRoomKey, createChatRooms } from '../../src/lib/server/chat-rooms.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
const a = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const b = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis

async function clearChat() {
	const keys = await a.keys('demos:chat:*')
	if (keys.length) await a.del(...keys)
}
afterEach(clearChat)
after(async () => { await clearChat(); await Promise.all([a.quit(), b.quit()]) })

const message = (userId, text) => JSON.stringify({ id: text, userId, text })

test('offered rooms come first and consume none of the 200 custom leases across replicas', async () => {
	const stores = [createChatRooms(a), createChatRooms(b)]
	for (const room of CHAT_OFFERED_ROOMS) assert.equal(await stores[0].admit(room, 'first'), true)
	const writes = await Promise.all(Array.from({ length: 205 }, (_, i) =>
		stores[i % 2].push(`room-${i}`, 'hello', `visitor-${i}`)))
	assert.equal(writes.filter(w => w.admitted).length, CHAT_ROOM_LIMITS.rooms)
	const refused = writes.findIndex(w => !w.admitted)
	assert.equal(await a.exists(chatRoomKey(`room-${refused}`)), 0)
	assert.equal((await stores[1].stats()).rooms, 200)
	assert.equal((await stores[0].tracked()).length, 203)
	for (const room of CHAT_OFFERED_ROOMS) assert.equal((await stores[1].push(room, 'hello', 'first')).admitted, true)
})

test('one identity cannot take all rooms; other identities can use its existing rooms', async () => {
	const limits = { rooms: 3, roomsPerIdentity: 1 }
	const store = createChatRooms(a, limits)
	const peer = createChatRooms(b, limits)
	const batch = await Promise.all([store.admit('one', 'alice'), peer.admit('two', 'alice')])
	assert.equal(batch.filter(Boolean).length, 1)
	const open = batch[0] ? 'one' : 'two'
	assert.equal(await peer.admit(open, 'bob'), true)
	assert.equal(await peer.admit('three', 'bob'), true)
	assert.equal((await store.push(open, 'hi', 'bob')).admitted, true)
	assert.equal(await peer.admit('four', 'carol'), true)
	assert.equal(await store.admit('five', 'dave'), false)
	const { rooms, rejections } = await peer.stats()
	assert.equal(rooms, 3)
	assert.equal(rejections.owner_rooms, 1)
	assert.equal(rejections.fleet_rooms, 1)
})

test('sender and fleet byte allowances use exact UTF-8 bytes and a byte refusal cannot reserve a room', async () => {
	const limits = { rooms: 4, roomsPerIdentity: 2, bytes: 11, bytesPerIdentity: 8 }
	const store = createChatRooms(a, limits)
	const peer = createChatRooms(b, limits)
	const text = String.fromCodePoint(0x1f642)
	const outcomes = await Promise.all([store.push('general', text, 'alice'), peer.push('random', text, 'alice')])
	assert.ok(outcomes.every(row => row.admitted))
	assert.equal((await store.push('refused', 'x', 'alice')).admitted, false)
	assert.equal(await a.exists(chatRoomKey('refused')), 0)
	assert.equal((await store.stats()).rooms, 0)
	assert.equal((await peer.push('three', 'hey', 'bob')).admitted, true)
	assert.equal((await store.push('general', 'x', 'carol')).admitted, false)
	assert.equal((await peer.stats()).bytes, 11)
	assert.deepEqual(await peer.empty('general'), [text])
	assert.equal((await store.push('general', 'x', 'alice')).admitted, true)
	const { bytes, rejections } = await peer.stats()
	assert.equal(bytes, 8)
	assert.equal(rejections.owner_bytes, 1)
	assert.equal(rejections.fleet_bytes, 1)
})

test('trimming refunds the actual previous sender and accounts for the replacement before checking limits', async () => {
	const store = createChatRooms(a, { messagesPerRoom: 2, bytes: 8, bytesPerIdentity: 5 })
	assert.equal((await store.push('general', 'aaa', 'alice')).admitted, true)
	assert.equal((await store.push('general', 'bbbbb', 'bob')).admitted, true)
	assert.deepEqual(await store.push('general', 'bbb', 'bob'), { admitted: false, evicted: [] })
	assert.deepEqual(await store.push('general', 'aaa', 'alice'), { admitted: true, evicted: ['aaa'] })
	assert.deepEqual(await store.push('general', 'cc', 'carol'), { admitted: true, evicted: ['bbbbb'] })
	assert.equal((await store.push('random', 'bbb', 'bob')).admitted, true)
	assert.deepEqual(await a.lrange(chatRoomKey('general'), 0, -1), ['aaa', 'cc'])
	assert.equal((await store.stats()).bytes, 8)
})

test('purge rotates dirty rooms, bounds each reply and keeps an occupied empty room charged', async () => {
	const limits = { rooms: 3, roomsPerIdentity: 1, purgeRooms: 1, purgeMessages: 2 }
	const store = createChatRooms(a, limits)
	const peer = createChatRooms(b, limits)
	for (const name of ['one', 'two', 'three']) {
		for (let i = 0; i < 5; i++) await store.push(name, `${name}-${i}`, name)
	}
	const first = []
	for (let i = 0; i < 3; i++) {
		const rooms = await peer.takePurgeRooms()
		assert.equal(rooms.length, 1)
		first.push(rooms[0])
		assert.equal((await peer.empty(rooms[0])).length, 2)
	}
	assert.deepEqual(first, ['one', 'two', 'three'])
	assert.equal((await store.stats()).backlog, 3)
	for (let i = 0; i < 6; i++) {
		const [room] = await peer.takePurgeRooms()
		assert.ok((await peer.empty(room)).length <= 2)
	}
	assert.deepEqual(await store.takePurgeRooms(), [])
	assert.equal((await store.stats()).bytes, 0)
	assert.equal((await store.stats()).rooms, 3)
	assert.equal(await peer.admit('four', 'else'), false)
	assert.equal((await store.push('one', 'again', 'one')).admitted, true)
})

test('Redis time governs lease expiry; renewal touches only existing live rooms and releases idle owner charges', async () => {
	const store = createChatRooms(a, { rooms: 2, roomsPerIdentity: 1 })
	const [seconds] = await a.time()
	const nearExpiry = Number(seconds) * 1000 - (CHAT_ROOM_LIMITS.idleSeconds - 60) * 1000
	const original = Date.now
	try {
		Date.now = () => original() + 10 * 86400_000
		await store.admit('occupied', 'alice')
	} finally { Date.now = original }
	const last = Number(await a.zscore('demos:chat:leases', 'occupied'))
	assert.ok(Math.abs(last - Number(seconds) * 1000) < 5000)
	await a.zadd('demos:chat:leases', nearExpiry, 'occupied')
	await store.renew(['occupied', 'unknown'])
	assert.ok(Number(await a.zscore('demos:chat:leases', 'occupied')) > nearExpiry)
	assert.equal(await a.zscore('demos:chat:leases', 'unknown'), null)
	await store.push('idle', 'retained', 'bob')
	await a.zadd('demos:chat:leases', 1, 'idle')
	await a.zadd('demos:chat:rooms', 1, 'idle')
	await a.del(chatRoomKey('idle'))
	await store.renew(['idle'])
	assert.equal(await a.zscore('demos:chat:leases', 'idle'), '1')
	assert.equal(await store.admit('replacement', 'bob'), true)
	assert.equal(await a.exists(chatRoomKey('idle')), 0)
	assert.equal((await store.stats()).bytes, 0)
	assert.equal(await store.admit('extra', 'carol'), false)
})

test('a naturally expired message list refunds sender charges before the next write to the same room', async () => {
	const store = createChatRooms(a, { bytesPerIdentity: 3 })
	await store.push('general', 'abc', 'alice')
	const ttl = await a.ttl(chatRoomKey('general'))
	assert.ok(ttl > 0 && ttl <= CHAT_ROOM_LIMITS.idleSeconds)
	await a.pexpire(chatRoomKey('general'), 1)
	for (let retries = 0; retries < 20 && await a.exists(chatRoomKey('general')); retries++) await sleep(5)
	assert.equal(await a.exists(chatRoomKey('general')), 0)
	assert.equal((await store.push('general', 'xyz', 'alice')).admitted, true)
	assert.equal((await store.stats()).bytes, 3)
})

test('previous indexed rows are charged from their actual payload and an old writer can update an adopted room', async () => {
	const older = message('alice', 'older')
	const another = message('bob', 'next')
	const limits = { bytes: Buffer.byteLength(older) + Buffer.byteLength(another), bytesPerIdentity: Buffer.byteLength(older) }
	const store = createChatRooms(a, limits)
	const [seconds] = await a.time()
	await a.rpush(chatRoomKey('old'), older)
	await a.zadd('demos:chat:rooms', Number(seconds) * 1000, 'old')
	assert.equal(await store.admit('old', 'bob'), true)
	assert.equal((await store.stats()).bytes, Buffer.byteLength(older))
	assert.equal((await store.push('general', 'x', 'alice')).admitted, false)
	await b.rpush(chatRoomKey('old'), another)
	await b.zadd('demos:chat:rooms', Number(seconds) * 1000, 'old')
	assert.equal(await store.reconcile(), true)
	assert.equal((await store.push('general', 'x', 'carol')).admitted, false)
	assert.deepEqual(await store.empty('old'), [older, another])
	assert.equal((await store.stats()).bytes, 0)
	assert.equal((await store.stats()).rooms, 1)
})

test('oversized legacy lists drain without collecting or publishing their full contents', async () => {
	const store = createChatRooms(a, { purgeMessages: 3, purgeRooms: 1 })
	const [seconds] = await a.time()
	const rows = Array.from({ length: 105 }, (_, i) => message('alice', String(i)))
	await a.rpush(chatRoomKey('old'), ...rows)
	await a.zadd('demos:chat:rooms', Number(seconds) * 1000, 'old')
	assert.equal((await store.push('general', 'hi', 'bob')).admitted, false)
	const extracted = []
	while (extracted.length < rows.length) {
		assert.deepEqual(await store.takePurgeRooms(), ['old'])
		const part = await store.empty('old')
		assert.ok(part.length > 0 && part.length <= 3)
		extracted.push(...part)
	}
	assert.deepEqual(extracted, rows)
	assert.deepEqual(await store.takePurgeRooms(), [])
	assert.equal((await store.stats()).bytes, 0)
	assert.equal((await store.push('general', 'hi', 'bob')).admitted, true)
})

test('invalid room and owner values allocate no Redis state', async () => {
	const store = createChatRooms(a)
	for (const invalid of ['', 'bad:name', 'a'.repeat(65)]) {
		assert.equal(await store.admit(invalid, 'alice'), false)
		assert.equal((await store.push(invalid, 'hello', 'alice')).admitted, false)
	}
	assert.equal(await store.admit('ordinary', ''), false)
	assert.deepEqual(await a.keys('demos:chat:*'), [])
})

test('a renewed room keeps its reservation after payload expiry and another room can spend the released bytes', async () => {
	const store = createChatRooms(a, { idleSeconds: 1, bytes: 3, bytesPerIdentity: 3 })
	await store.push('occupied', 'abc', 'alice')
	await sleep(650)
	await store.renew(['occupied'])
	await sleep(420)
	assert.equal(await a.exists(chatRoomKey('occupied')), 0)
	assert.equal((await store.push('general', 'def', 'bob')).admitted, true)
	assert.equal((await store.stats()).rooms, 1)
	assert.equal((await store.stats()).bytes, 3)
})

test('erasure severs durable owner lookups and frees the identity without giving away another reservation', async () => {
	const store = createChatRooms(a, { rooms: 3, roomsPerIdentity: 1, bytesPerIdentity: 4 })
	await store.push('mine', 'abcd', 'alice')
	await store.push('theirs', 'xyz', 'bob')
	assert.equal(await store.admit('also-mine', 'alice'), false)
	assert.equal((await store.push('general', 'x', 'alice')).admitted, false)
	assert.equal(await store.detach('alice'), 1)
	assert.equal(await store.detach('alice'), 0)
	assert.equal(await store.admit('also-mine', 'alice'), true)
	assert.equal((await store.push('general', 'defg', 'alice')).admitted, true)
	assert.equal(await store.admit('also-theirs', 'bob'), false)
	assert.equal((await store.stats()).bytes, 11)
	assert.deepEqual(await store.empty('mine'), ['abcd'])
	assert.equal((await store.stats()).bytes, 7)
	assert.equal((await store.push('random', 'x', 'alice')).admitted, false)
	assert.ok((await a.hvals('demos:chat:creators')).every(v => !['alice', 'bob'].includes(v)))
})

test('a clean Redis key scan finds unindexed lists and preserves live history from a clock-lagging older replica', async () => {
	const store = createChatRooms(a, { idleSeconds: 30 })
	const raw = message('alice', 'still live')
	for (const room of ['hidden', 'clock-lag']) {
		await b.rpush(chatRoomKey(room), raw)
		await b.expire(chatRoomKey(room), 29)
	}
	await b.zadd('demos:chat:rooms', 1, 'clock-lag')
	assert.equal((await store.stats()).ready, false)
	for (let i = 0; i < 10 && !await store.reconcile(); i++) { /* continue bounded pages */ }
	assert.equal((await store.stats()).ready, true)
	assert.ok((await store.stats()).lastVerified > 0)
	assert.deepEqual((await store.tracked()).sort(), ['clock-lag', 'hidden'])
	assert.equal((await store.stats()).bytes, 2 * Buffer.byteLength(raw))
	assert.deepEqual(await a.lrange(chatRoomKey('clock-lag'), 0, -1), [raw])

	// A later pre-index writer touches neither index. Repeated maintenance
	// notices it, completes a fresh scan and accounts for its retained bytes.
	await b.rpush(chatRoomKey('late'), raw)
	await b.expire(chatRoomKey('late'), 29)
	for (let i = 0; i < 200; i++) {
		await store.tracked()
		if ((await store.stats()).bytes === 3 * Buffer.byteLength(raw) && (await store.stats()).ready) break
	}
	assert.equal((await store.stats()).bytes, 3 * Buffer.byteLength(raw))
	assert.equal((await store.stats()).ready, true)
})

test('a later legacy append cannot relink the erased author of a surviving shared-room message', async () => {
	const store = createChatRooms(a)
	const prior = message('alice', 'original')
	const added = message('bob', 'added')
	await store.push('shared', prior, 'alice')
	assert.equal(await store.detach('alice'), 1)
	await b.rpush(chatRoomKey('shared'), added)
	await b.pexpire(chatRoomKey('shared'), 30_000)
	const [seconds] = await b.time()
	await b.zadd('demos:chat:rooms', Number(seconds) * 1000, 'shared')
	for (let i = 0; i < 10 && !await store.reconcile(); i++) { /* continue bounded pages */ }
	assert.equal((await store.stats()).ready, true)
	assert.equal(await store.detach('alice'), 0)
	assert.equal(await store.detach('bob'), 0)
	assert.equal((await store.stats()).bytes, Buffer.byteLength(prior) + Buffer.byteLength(added))
})

test('ordinary writes stay available between pages of a healthy periodic inventory', async () => {
	const peer = createChatRooms(b)
	assert.equal(await peer.admit('occupied', 'alice'), true)
	assert.equal((await peer.stats()).ready, true)
	await a.hset('demos:chat:reconcile', 'verified', 1)
	let observed = false
	const instrumented = Object.create(a)
	instrumented.evalsha = async (...args) => {
		const result = await a.evalsha(...args)
		if (!observed && args.at(-1) === 'heartbeat') {
			observed = true
			assert.equal(result, 0)
			assert.equal((await peer.stats()).ready, true)
			assert.equal((await peer.push('general', 'available', 'bob')).admitted, true)
		}
		return result
	}
	await createChatRooms(instrumented).tracked()
	assert.equal(observed, true)
	assert.equal((await peer.stats()).ready, true)
})

test('a session erased while chat admission is waiting cannot re-create its identity association', async () => {
	const peer = createChatRooms(b)
	const sessionKey = 'demos:chat:test-session'
	await b.hset(sessionKey, 'id', 'alice')
	assert.equal(await peer.admit('occupied', 'alice', { sessionKey }), true)
	let resume
	let waiting
	const release = new Promise(resolve => { resume = resolve })
	const began = new Promise(resolve => { waiting = resolve })
	const instrumented = Object.create(a)
	instrumented.eval = (...args) => a.eval(...args)
	instrumented.evalsha = async (...args) => {
		const result = await a.evalsha(...args)
		if (args.at(-1) === '') { waiting(); await release }
		return result
	}
	const store = createChatRooms(instrumented)
	const pending = assert.rejects(store.push('later', 'pending', 'alice', { sessionKey, isCurrent: () => true }), ChatIdentityRevokedError)
	await began
	await b.del(sessionKey)
	assert.equal(await peer.detach('alice'), 1)
	resume()
	await pending
	assert.equal(await peer.detach('alice'), 0)
	assert.equal(await a.exists(chatRoomKey('later')), 0)
	assert.equal((await peer.stats()).rooms, 1)
	assert.equal((await peer.stats()).bytes, 0)

	await b.hset(sessionKey, 'id', 'bob')
	await assert.rejects(peer.admit('mismatched', 'alice', { sessionKey }), ChatIdentityRevokedError)
	await assert.rejects(peer.push('local', 'x', 'ephemeral', { isCurrent: () => false }), ChatIdentityRevokedError)
	assert.equal((await peer.push('general', 'accepted', 'bob', { sessionKey, isCurrent: () => true })).admitted, true)
})

test('Forget before first inventory cannot recreate a historic author or charge a joiner as its creator', async () => {
	const store = createChatRooms(a, { rooms: 2, roomsPerIdentity: 1, bytesPerIdentity: 4, messagesPerRoom: 1 })
	const historic = message('alice', 'old')
	await b.rpush(chatRoomKey('old'), historic)
	await b.expire(chatRoomKey('old'), 60)
	assert.equal(await store.detach('alice'), 0)
	for (let i = 0; i < 10 && !await store.reconcile(); i++) { /* continue bounded pages */ }
	assert.equal((await store.stats()).ready, true)
	assert.equal((await store.stats()).legacyBytes, Buffer.byteLength(historic))
	assert.equal((await store.stats()).legacyRooms, 1)
	assert.equal(await store.detach('alice'), 0)
	assert.equal(await store.admit('old', 'bob'), true)
	assert.equal(await store.admit('created', 'bob'), true)
	assert.equal(await store.admit('third', 'carol'), false)
	assert.equal((await store.push('general', 'x', 'alice')).admitted, false)
	assert.deepEqual(await store.push('old', 'ab', 'alice'), { admitted: true, evicted: [historic] })
	assert.equal((await store.stats()).legacyBytes, 0)
	assert.equal((await store.push('general', 'cd', 'alice')).admitted, true)
	assert.equal((await store.push('random', 'x', 'alice')).admitted, false)
	assert.equal((await store.stats()).bytes, 4)
})

test('a shrinking replacement of legacy data can repay a fleet overdraft while refusing growth', async () => {
	const store = createChatRooms(a, { bytes: 5, bytesPerIdentity: 1000, messagesPerRoom: 1 })
	const historic = message('alice', 'original')
	await b.rpush(chatRoomKey('old'), historic)
	await b.expire(chatRoomKey('old'), 60)
	for (let i = 0; i < 10 && !await store.reconcile(); i++) { /* continue bounded pages */ }
	assert.equal((await store.stats()).ready, true)
	assert.equal((await store.push('general', 'x', 'bob')).admitted, false)
	assert.deepEqual(await store.push('old', 'smaller', 'bob'), { admitted: true, evicted: [historic] })
	assert.equal((await store.stats()).bytes, 7)
	assert.equal((await store.push('general', 'x', 'alice')).admitted, false)
	assert.deepEqual(await store.push('old', 'four', 'bob'), { admitted: true, evicted: ['smaller'] })
	assert.equal((await store.push('general', 'x', 'alice')).admitted, true)
	assert.equal((await store.stats()).bytes, 5)
})

test('surplus legacy data leaves the inventory incomplete until bounded purge can drain it', async () => {
	const store = createChatRooms(a, { rooms: 1, purgeMessages: 1 })
	assert.equal(await store.admit('occupied', 'alice'), true)
	await b.rpush(chatRoomKey('old'), 'one', 'two')
	await b.zadd('demos:chat:rooms', 1, 'old')
	assert.equal(await store.reconcile(), false)
	assert.equal((await store.stats()).ready, false)
	assert.equal((await store.stats()).rooms, 1)
	assert.deepEqual(await store.takePurgeRooms(), ['old'])
	assert.deepEqual(await store.empty('old'), ['one'])
	assert.deepEqual(await store.takePurgeRooms(), ['old'])
	assert.deepEqual(await store.empty('old'), ['two'])
	for (let i = 0; i < 10 && !await store.reconcile(); i++) { /* continue bounded pages */ }
	assert.equal((await store.stats()).ready, true)
	assert.deepEqual(await store.tracked(), ['occupied'])
	assert.equal(await store.admit('replacement', 'bob'), false)
})


test('post-drain inventory restarts even if an older pass was halfway through', async () => {
	const [seconds] = await a.time()
	await a.hset('demos:chat:reconcile', 'ready', 0, 'phase', 'data', 'cursor', 0)
	// The outgoing writer admitted this room after the earlier index phase.
	await b.zadd('demos:chat:rooms', Number(seconds) * 1000, 'late-reservation')
	const store = createChatRooms(a)
	assert.equal(await store.reconcile({ restart: true }), true)
	const stats = await store.stats()
	assert.equal(stats.ready, true)
	assert.equal(stats.legacyRooms, 1)
	assert.equal(stats.rooms, 1)
})

test('natural room payload expiry refunds in place without tripping legacy reconciliation or blocking chat', async () => {
	const store = createChatRooms(a, { idleSeconds: 60, bytes: 100, bytesPerIdentity: 100 })
	const padKeys = Array.from({ length: 2000 }, (_, i) => `demos:chat-pad:${i}`)
	try {
		assert.equal((await store.push('occupied', 'abc', 'alice')).admitted, true)
		assert.equal((await store.stats()).ready, true)
		const pipe = a.pipeline()
		for (const key of padKeys) pipe.set(key, '1')
		await pipe.exec()
		await a.pexpire(chatRoomKey('occupied'), 1)
		for (let i = 0; i < 40 && await a.exists(chatRoomKey('occupied')); i++) await sleep(5)
		assert.equal(await a.exists(chatRoomKey('occupied')), 0)
		// Force the next warm page (as occurs 250ms after the prior page or on heartbeat).
		await a.hset('demos:chat:reconcile', 'next-page', 0, 'phase', 'rooms', 'cursor', 0)
		assert.equal((await store.push('general', 'still-open', 'bob')).admitted, true)
		const stats = await store.stats()
		assert.equal(stats.ready, true)
		assert.equal(stats.rejections.legacy_pending, 0)
		assert.equal(stats.rooms, 1)
		assert.equal(stats.bytes, Buffer.byteLength('still-open'))
		assert.equal(await a.zcard('demos:chat:reconcile-pending'), 0)
		assert.equal(await a.exists('demos:chat:charges:occupied'), 0)

		// Set up four naturally expired custom rooms (both wire list and lease expired).
		// reap() takes LIMIT 0 1 in CHAT_WARM and once more in CHAT_WRITE maintenance,
		// so at least 2 of the 4 must be released in place by discoverRoom without
		// tripping legacy reconciliation.
		const expiring = ['expiring-0', 'expiring-1', 'expiring-2', 'expiring-3']
		for (const name of expiring) {
			assert.equal((await store.push(name, 'xyz', 'carol')).admitted, true)
			await a.pexpire(chatRoomKey(name), 1)
		}
		for (const name of expiring) {
			for (let i = 0; i < 40 && await a.exists(chatRoomKey(name)); i++) await sleep(5)
			assert.equal(await a.exists(chatRoomKey(name)), 0)
			await a.zadd('demos:chat:leases', 1, name)
			await a.zadd('demos:chat:rooms', 1, name)
		}
		await a.hset('demos:chat:reconcile', 'next-page', 0, 'phase', 'rooms', 'cursor', 0)
		assert.equal((await store.push('general', 'after-idle', 'bob')).admitted, true)
		// Assert before stats() so CHAT_STATS's reap() cannot mask unreleased leases.
		for (const name of expiring) {
			assert.equal(await a.zscore('demos:chat:leases', name), null)
			assert.equal(await a.exists(`demos:chat:charges:${name}`), 0)
		}
		const afterIdle = await store.stats()
		assert.equal(afterIdle.ready, true)
		assert.equal(afterIdle.rejections.legacy_pending, 0)
		assert.equal(afterIdle.rooms, 1)
		assert.equal(afterIdle.bytes, Buffer.byteLength('still-open') + Buffer.byteLength('after-idle'))
	} finally {
		for (let i = 0; i < padKeys.length; i += 500) await a.unlink(...padKeys.slice(i, i + 500))
	}
})
