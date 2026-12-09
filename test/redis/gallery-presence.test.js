import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createGalleryPresence } from '../../src/lib/server/gallery-presence.js'

test('gallery counts deduplicate replicas and repair refused deliveries', async (t) => {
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
	first.start(platform)
	second.start(platform)
	t.after(async () => {
		await Promise.all([first.stop(), second.stop()])
		const keys = await redis.redis.keys(prefix + '*')
		if (keys.length) await redis.redis.del(...keys)
		await redis.quit()
	})

	const id = crypto.randomUUID()
	const socket = (identity) => ({ getUserData: () => ({ id: identity, name: 'visitor', color: 'blue' }) })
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
	const profileKey = redis.key('gallery:{presence}:profiles')
	await redis.redis.call('HPEXPIRE', profileKey, 1, 'FIELDS', 1, c.getUserData().id)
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
	await redis.redis.pexpire(profileKey, 1)
	await new Promise(resolve => setTimeout(resolve, 10))
	await second.refresh()
	assert.deepEqual(await second.initial('recipients'), [])
	assert.deepEqual(frames.at(-1), { topic: 'recipients', event: 'set', data: [] })
})
