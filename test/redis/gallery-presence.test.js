import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createGalleryPresence } from '../../src/lib/server/gallery-presence.js'

test('gallery counts deduplicate replicas and repair refused deliveries', async (t) => {
	// Explicit refreshes bracket each Redis operation and simulate a paused worker.
	// Keep the background sampler from renewing leases between them.
	t.mock.timers.enable({ apis: ['setInterval'] })
	if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
	const prefix = 'test:gallery:' + crypto.randomUUID() + ':'
	const redis = createRedisClient({ url: process.env.REDIS_TEST_URL, keyPrefix: prefix })
	const board = crypto.randomUUID()
	let count = 0
	let clock = 0
	const config = { redis, countBoard: async topic => {
		assert.equal(topic, 'board:' + board)
		return count
	}, now: () => clock }
	const first = createGalleryPresence(config)
	const second = createGalleryPresence(config)
	const frames = []
	let refuse = ''
	const platform = { publish(topic, event, data, options) {
		assert.deepEqual(options, { relay: false, seq: false })
		if (refuse === topic) return false
		frames.push({ topic, event, data })
		return true
	} }
	await first.start(platform)
	await second.start(platform)
	t.after(async () => {
		await Promise.all([first.stop(), second.stop()])
		const keys = await redis.redis.keys(prefix + '*')
		if (keys.length) await redis.redis.del(...keys)
		await redis.quit()
	})

	const id = crypto.randomUUID()
	const closed = []
	const socket = (identity) => ({
		getUserData: () => ({ id: identity, name: 'visitor', color: 'blue' }),
		end: (code, reason) => closed.push([identity, code, reason])
	})
	const a = socket(id), b = socket(id), c = socket(crypto.randomUUID())
	first.open(a)
	second.open(b)
	second.open(c)
	const boardTopic = 'board:' + board
	first.joinBoard(a, boardTopic)
	count = 1
	await first.refresh()
	for (const kind of ['online', 'boards', 'recipients']) second.options(kind).onSubscribe({}, kind)
	await second.refresh()
	assert.equal(await second.initial('online'), 2)
	assert.deepEqual(await second.initial('boards'), [{ id: board, count: 1 }])
	assert.equal((await second.initial('recipients')).length, 2)
	frames.length = 0
	await second.refresh()
	assert.deepEqual(frames, [], 'unchanged counts and rosters stay silent')

	// A joining subscriber loads the current count even when the previous
	// publication was refused. It still needs the return to the older count.
	refuse = 'online'
	second.close(c)
	await second.refresh()
	second.options('online').onSubscribe({}, 'online')
	assert.equal(await second.initial('online'), 1)
	refuse = ''
	second.open(c)
	frames.length = 0
	await second.refresh()
	assert.deepEqual(frames.filter(frame => frame.topic === 'online'), [{ topic: 'online', event: 'set', data: 2 }])
	second.options('online').onUnsubscribe({}, 'online')

	first.close(a)
	await first.refresh()
	count = 0
	refuse = 'boards'
	await second.refresh()
	assert.equal(await second.initial('online'), 2, 'the other replica still holds this identity')
	refuse = ''
	await second.refresh()
	assert.deepEqual(frames.pop(), { topic: 'boards', event: 'refreshed', data: [] })

	refuse = 'online'
	assert.equal(await first.purgeUser(null, id), 1)
	await second.refresh()
	assert.equal((await second.initial('recipients')).length, 1)
	refuse = ''
	await second.refresh()
	assert.deepEqual(frames.pop(), { topic: 'online', event: 'set', data: 1 })
	clock += 16000
	await second.refresh()
	assert.equal(await second.initial('online'), 1, 'a surviving socket cannot renew its erased identity')
	second.close(b)
	// Redis can expire a profile before the last owner's close arrives.
	// Removing its outstanding count lease must still invalidate the roster.
	const profileKey = user => redis.key('gallery:{presence}:profile:' + user)
	await redis.redis.pexpire(profileKey(c.getUserData().id), 1)
	await new Promise(resolve => setTimeout(resolve, 10))
	second.close(c)
	await second.refresh()
	assert.deepEqual(await second.initial('recipients'), [])

	assert.equal(await second.initial('online'), 0)

	// A crashed worker's final index and profile may both expire before
	// anyone samples again, without a writer to increment the revision.
	first.open(a)
	await redis.redis.del(redis.key('gallery:{presence}:forgot:' + id))
	await first.refresh()
	await second.refresh()
	assert.equal((await second.initial('recipients')).length, 1)
	await redis.redis.pexpire(redis.key('gallery:{presence}:online'), 1)
	await redis.redis.pexpire(profileKey(id), 1)
	await new Promise(resolve => setTimeout(resolve, 10))
	await second.refresh()
	assert.deepEqual(await second.initial('recipients'), [])
	assert.deepEqual(frames.at(-1), { topic: 'recipients', event: 'set', data: [] })

	// A partitioned holder can miss both a forget and its short-lived
	// marker. Its late renewal must require a newly authenticated socket.
	await second.purgeUser(null, id)
	await redis.redis.del(redis.key('gallery:{presence}:forgot:' + id))
	clock += 91000
	await first.refresh()
	assert.deepEqual(closed, [[id, 1012, 'presence_reconnect']])
	const delayed = socket(crypto.randomUUID())
	first.open(delayed)
	const delayedId = delayed.getUserData().id
	await second.purgeUser(null, delayedId)
	await redis.redis.del(redis.key('gallery:{presence}:forgot:' + delayedId))
	await first.refresh()
	assert.deepEqual(closed.at(-1), [delayedId, 1012, 'presence_reconnect'])
	await second.refresh()
	assert.deepEqual(await second.initial('recipients'), [])

	// A first write queued before the rotation that erased its identity is
	// refused for good, on every later flush too. No session cookie is required.
	const incoming = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
	for (const identity of incoming) first.open(socket(identity))
	for (const identity of [crypto.randomUUID(), incoming[1], crypto.randomUUID()]) {
		await second.purgeUser(null, identity)
	}
	await redis.redis.del(redis.key('gallery:{presence}:forgot:' + incoming[1]))
	const before = closed.length
	await first.refresh()
	await first.refresh()
	await second.refresh()
	assert.deepEqual(closed.slice(before), [[incoming[1], 1012, 'presence_reconnect']])
	assert.deepEqual((await second.initial('recipients')).map(p => p.id).sort(), [incoming[0], incoming[2]].sort())
})

// Two workers on one isolated key prefix. The first one consults `refused`
// the way the app consults session revocation.
async function gallery(t, firstNow = () => 0) {
	t.mock.timers.enable({ apis: ['setInterval'] })
	if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
	const prefix = 'test:gallery:' + crypto.randomUUID() + ':'
	const redis = createRedisClient({ url: process.env.REDIS_TEST_URL, keyPrefix: prefix })
	const config = { redis, countBoard: async () => 0, now: () => 0 }
	const first = createGalleryPresence({ ...config, now: firstNow })
	const second = createGalleryPresence(config)
	const frames = []
	const platform = { publish: (topic, event, data) => frames.push({ topic, event, data }) }
	const refused = new Set()
	await first.start(platform, { refuses: ws => refused.has(ws) })
	await second.start(platform)
	const extra = []
	t.after(async () => {
		await Promise.all([first.stop(), second.stop(), ...extra.map(presence => presence.stop())])
		const keys = await redis.redis.keys(prefix + '*')
		if (keys.length) await redis.redis.del(...keys)
		await redis.quit()
	})
	second.options('recipients').onSubscribe({}, 'recipients')
	const closed = []
	const socket = (identity = crypto.randomUUID()) => ({
		getUserData: () => ({ id: identity, name: 'visitor', color: 'blue' }),
		end: (code, reason) => closed.push([identity, code, reason])
	})
	return {
		redis, first, second, refused, closed, socket, frames,
		history: redis.key('gallery:{presence}:rotations'),
		generation: redis.key('gallery:{presence}:generation'),
		worker() {
			const presence = createGalleryPresence(config)
			extra.push(presence)
			return presence
		},
		async roster() {
			await second.refresh()
			return (await second.initial('recipients')).map(p => p.id)
		}
	}
}

test('a join during the last departure flush never loads or broadcasts zero', async (t) => {
	const { first, socket, frames } = await gallery(t)
	const online = first.options('online')
	const previous = socket()
	first.open(previous)
	online.onSubscribe({}, 'online')
	assert.equal(await first.initial('online'), 1)
	online.onUnsubscribe({}, 'online')
	first.close(previous)
	frames.length = 0

	const departure = first.refresh()
	// Give the sampler a chance to hand the departure to Redis.
	await Promise.resolve()
	first.open(socket())
	online.onSubscribe({}, 'online')
	const count = await first.initial('online')
	await departure
	assert.equal(count, 1)
	await first.refresh()
	assert.deepEqual(frames, [{ topic: 'online', event: 'set', data: 1 }])
})

test('initial recipients reflect replacements before the next broadcast, even at the same count', async (t) => {
	const { first, second, socket, frames } = await gallery(t)
	const previous = socket(), seller = socket(), bidder = socket()
	second.open(previous)
	second.open(seller)
	await second.refresh()
	const ids = async () => (await second.initial('recipients')).map(p => p.id).sort()
	const expected = pair => pair.map(s => s.getUserData().id).sort()
	assert.deepEqual(await ids(), expected([seller, previous]))
	frames.length = 0
	second.close(previous)
	second.open(bidder)
	second.options('recipients').onSubscribe({}, 'recipients')
	assert.deepEqual(await ids(), expected([seller, bidder]))
	// No local change on the reading worker when the next user joins remotely.
	first.open(previous)
	await first.refresh()
	assert.deepEqual(await ids(), expected([seller, bidder, previous]))
	assert.deepEqual(frames, [], 'loading a stream does not broadcast to existing subscribers')
	await second.refresh()
	assert.deepEqual(frames.map(f => f.data.map(p => p.id).sort()), [expected([seller, bidder, previous])])
})

test('new count loaders share membership reads without broadcasting or fetching profiles', async (t) => {
	const { first, socket, frames, redis } = await gallery(t)
	const read = t.mock.method(redis.redis, 'eval')
	const profiles = t.mock.method(redis.redis, 'mget')
	const online = first.options('online')
	const requests = []
	for (let i = 0; i < 10; i++) {
		first.open(socket())
		online.onSubscribe({}, 'online')
		requests.push(first.initial('online'))
	}
	assert.deepEqual(await Promise.all(requests), Array(10).fill(10))
	assert.equal(read.mock.callCount(), 1)
	assert.equal(profiles.mock.callCount(), 0)
	assert.deepEqual(frames, [])
	await first.refresh()
	assert.deepEqual(frames, [{ topic: 'online', event: 'set', data: 10 }])
})

test('a count seen only by a loader still gets corrected when the change reverses', async (t) => {
	const { first, socket, frames } = await gallery(t)
	const online = first.options('online')
	first.open(socket())
	online.onSubscribe({}, 'online')
	await first.refresh()
	const visitor = socket()
	first.open(visitor)
	online.onSubscribe({}, 'online')
	assert.equal(await first.initial('online'), 2)
	first.close(visitor)
	await first.refresh()
	assert.deepEqual(frames.map(f => f.data), [1, 1])
})

test('push recipients use current leases, exclude the seller and fetch only the capped profiles', async (t) => {
	const { first, second, socket, redis } = await gallery(t)
	const seller = socket(), previous = socket(), current = socket()
	const sellerId = seller.getUserData().id
	const previousId = previous.getUserData().id
	const currentId = current.getUserData().id
	first.open(seller)
	first.open(previous)
	await first.refresh()
	first.close(previous)
	first.open(current)
	assert.deepEqual((await first.pushRecipients(sellerId, 50)).map(u => u.id), [currentId])
	assert.deepEqual(await second.pushRecipients(sellerId, 50, [previousId]), [])
	assert.deepEqual((await second.pushRecipients(sellerId, 50, [previousId, currentId])).map(u => u.id), [currentId])
	assert.deepEqual((await second.pushRecipients(sellerId, 50, [currentId])).map(u => u.id), [currentId])

	for (let i = 0; i < 80; i++) first.open(socket())
	const mget = t.mock.method(redis.redis, 'mget')
	const users = await first.pushRecipients(sellerId, 50)
	assert.equal(new Set(users.map(u => u.id)).size, 50)
	assert.ok(!users.some(u => u.id === sellerId))
	assert.deepEqual(mget.mock.calls.map(call => call.arguments.length), [50])
	await redis.redis.del(redis.key('gallery:{presence}:profile:' + currentId))
	assert.deepEqual(await second.pushRecipients(sellerId, 50, [currentId]), [], 'a lease alone cannot receive an invitation')
})

for (const departure of ['disconnect', 'erasure']) {
	test(`a bidder's ${departure} during the profile read keeps the other invitations`, async t => {
		const { first, second, socket, redis } = await gallery(t)
		const seller = socket(), bidder = socket(), leaving = socket()
		const sellerId = seller.getUserData().id
		const bidderId = bidder.getUserData().id
		const leavingId = leaving.getUserData().id
		first.open(seller)
		second.open(bidder)
		second.open(leaving)
		await second.refresh()

		// Interrupt the real two-worker read after Redis has chosen both IDs.
		const read = redis.redis.mget.bind(redis.redis)
		const mget = t.mock.method(redis.redis, 'mget', async (...keys) => {
			assert.deepEqual(keys.slice().sort(), [bidderId, leavingId].map(id => redis.key('gallery:{presence}:profile:' + id)).sort())
			if (departure === 'erasure') await second.purgeUser(null, leavingId)
			else {
				second.close(leaving)
				await second.initial('online')
			}
			return read(...keys)
		})
		const users = await first.pushRecipients(sellerId, 50)
		assert.equal(mget.mock.callCount(), 1)
		assert.deepEqual(users, [bidder.getUserData()])
	})
}

test('renewing the first bidder on a different worker keeps the same 50 invitations until someone leaves', async (t) => {
	let now = 0
	const { first, second, socket, redis, frames } = await gallery(t, () => now)
	const early = socket('00000000-0000-4000-8000-000000000000')
	const earlyId = early.getUserData().id
	const seller = socket()
	const sellerId = seller.getUserData().id
	first.open(early)
	await first.refresh()
	second.open(seller)
	const others = Array.from({ length: 50 }, () => socket())
	for (const visitor of others) second.open(visitor)
	await second.refresh()
	const preview = (await second.initial('recipients')).map(u => u.id).filter(id => id !== sellerId).slice(0, 50)
	assert.equal(preview[0], earlyId)
	const invitations = async () => (await second.pushRecipients(sellerId, 50)).map(u => u.id)
	assert.deepEqual(await invitations(), preview)
	frames.length = 0

	// Advance only the first worker's renewal clock. Verify that Redis
	// really did move its sole bidder from the first lease to the last.
	await new Promise(resolve => setTimeout(resolve, 5))
	now = 16000
	await first.refresh()
	const leases = await redis.redis.zrange(redis.key('gallery:{presence}:online'), 0, -1)
	assert.equal(leases.at(-1), earlyId)
	await second.refresh()
	assert.deepEqual(frames, [])
	assert.deepEqual(await invitations(), preview)

	first.close(early)
	await first.refresh()
	assert.deepEqual((await invitations()).sort(), others.map(s => s.getUserData().id).sort())
})

test('a history that cannot reach a pending first write keeps the visitor connected and counted', async (t) => {
	const { redis, first, second, closed, socket, history, roster, worker } = await gallery(t)

	// Erasures keep arriving faster than the history can bridge, also
	// between the first write and the one that checks it again.
	const waiting = socket()
	first.open(waiting)
	for (let round = 0; round < 2; round++) {
		for (let i = 0; i < 33; i++) await second.purgeUser(null, crypto.randomUUID())
		assert.equal(await redis.redis.llen(history), 32)
		await first.refresh()
	}
	assert.deepEqual(closed, [], 'unrelated erasures disconnect nobody')
	assert.ok((await roster()).includes(waiting.getUserData().id), 'the pending visitor is counted')

	const tooOld = socket()
	first.open(tooOld)
	await second.purgeUser(null, crypto.randomUUID())
	const step = JSON.parse(await redis.redis.lindex(history, 0))
	step[3] -= 46000
	await redis.redis.lset(history, 0, JSON.stringify(step))
	await second.purgeUser(null, crypto.randomUUID())
	await first.refresh()
	await first.refresh()
	assert.deepEqual(closed, [])
	assert.ok((await roster()).includes(tooOld.getUserData().id))

	// A worker whose boot read of the generation failed observed none.
	const cold = worker()
	const visitor = socket()
	cold.open(visitor)
	await cold.refresh()
	await cold.refresh()
	assert.deepEqual(closed, [])
	assert.ok((await roster()).includes(visitor.getUserData().id))
})

test('an identity that session revocation refuses is not registered when its write is checked again', async (t) => {
	const { redis, first, second, refused, closed, socket, roster } = await gallery(t)
	const revoked = socket()
	first.open(revoked)
	for (let i = 0; i < 33; i++) await second.purgeUser(null, crypto.randomUUID())
	await first.refresh()
	refused.add(revoked)
	await first.refresh()
	await first.refresh()
	assert.deepEqual(closed, [], 'revocation, not the gallery, closes the socket')
	assert.ok(!(await roster()).includes(revoked.getUserData().id))

	// Vouching never overrides a rotation that names the identity.
	const erased = socket()
	first.open(erased)
	for (let i = 0; i < 33; i++) await second.purgeUser(null, crypto.randomUUID())
	await first.refresh()
	const id = erased.getUserData().id
	await second.purgeUser(null, id)
	await redis.redis.del(redis.key('gallery:{presence}:forgot:' + id))
	await first.refresh()
	await first.refresh()
	assert.deepEqual(closed, [[id, 1012, 'presence_reconnect']])
	assert.ok(!(await roster()).includes(id))
})

test('one erasure rotates the generation once across every scope', async (t) => {
	const { redis, second, history, generation } = await gallery(t)
	const before = await redis.redis.get(generation)
	const erased = crypto.randomUUID()
	await second.purgeUser(null, erased)
	const rotated = await redis.redis.get(generation)
	assert.notEqual(rotated, before)
	for (const tenant of ['acme', 'globex']) await second.purgeUser(tenant, erased)
	assert.equal(await redis.redis.get(generation), rotated, 'the later scopes leave the generation alone')
	assert.equal(await redis.redis.llen(history), 1)
})
