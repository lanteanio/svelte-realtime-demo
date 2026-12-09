import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createGalleryPresence } from '../../src/lib/server/gallery-presence.js'

test('gallery counts deduplicate replicas and repair refused deliveries', async (t) => {
	// Explicit refreshes bracket each Redis operation and simulate a paused worker.
	// Keep the background sampler from renewing its lease during the 33 rotations.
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

	// First writes queued before a rotation are safe only when the history
	// proves this identity was never erased. No session cookie is required.
	const incoming = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
	for (const identity of incoming) first.open(socket(identity))
	for (const identity of [crypto.randomUUID(), incoming[1], crypto.randomUUID()]) {
		await second.purgeUser(null, identity)
	}
	await redis.redis.del(redis.key('gallery:{presence}:forgot:' + incoming[1]))
	const before = closed.length
	await first.refresh()
	await second.refresh()
	assert.deepEqual(closed.slice(before), [[incoming[1], 1012, 'presence_reconnect']])
	assert.deepEqual((await second.initial('recipients')).map(p => p.id).sort(), [incoming[0], incoming[2]].sort())

	const waiting = crypto.randomUUID()
	first.open(socket(waiting))
	for (let i = 0; i < 33; i++) await second.purgeUser(null, crypto.randomUUID())
	const history = redis.key('gallery:{presence}:rotations')
	assert.equal(await redis.redis.llen(history), 32)
	await first.refresh()
	assert.deepEqual(closed.at(-1), [waiting, 1012, 'presence_reconnect'])

	const tooOld = crypto.randomUUID()
	first.open(socket(tooOld))
	await second.purgeUser(null, crypto.randomUUID())
	const step = JSON.parse(await redis.redis.lindex(history, 0))
	step[3] -= 46000
	await redis.redis.lset(history, 0, JSON.stringify(step))
	await second.purgeUser(null, crypto.randomUUID())
	await first.refresh()
	assert.deepEqual(closed.at(-1), [tooOld, 1012, 'presence_reconnect'])
})
