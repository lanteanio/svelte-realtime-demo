import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { redisTime } from '../helpers/redis-clock.js'
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay'
import { createDemoReplay } from '../../src/lib/server/demo-replay.js'
import { createRealtimeBreaker } from '../../src/lib/server/redis-breakers.js'
import { boardHooks, localRevocation } from '../helpers/board-observer.js'

if (!process.env.REDIS_TEST_URL) throw new Error('An isolated test Redis is required')

test('only reading a buffered ticker row marks its delivery as replay', async () => {
	const client = createRedisClient({ url: process.env.REDIS_TEST_URL, keyPrefix: 'demo-replay:' + randomUUID() + ':' })
	try {
		const replay = createDemoReplay(client, createRealtimeBreaker())
		const sent = []
		const platform = { publish(topic, event, data) { sent.push(data.tier); return true } }
		for (const topic of ['demos:fromseq:events', '@t/acme/demos:fromseq:events', '@t/globex/demos:fromseq:events', 'other']) {
			const row = { seq: 1, id: 'evt-1', ts: 1, tier: 'live' }
			await replay.publish(platform, topic, 'created', row)
			const stored = await replay.read(topic, 0)
			assert.equal(stored.events.length, 1)
			assert.deepEqual(stored.events[0].data, { ...row, tier: topic === 'other' ? 'live' : 'replay' })
			assert.equal(row.tier, 'live')
		}
		assert.deepEqual(sent, ['live', 'live', 'live', 'live'])
	} finally { await client.redis.quit() }
})

test('the configured replay history and cursor expire after an idle hour', async () => {
	const prefix = 'demo-replay:' + randomUUID() + ':'
	const client = createRedisClient({ url: process.env.REDIS_TEST_URL, keyPrefix: prefix })
	try {
		const replay = createDemoReplay(client, createRealtimeBreaker())
		const start = await redisTime(client.redis)
		await replay.publish({ publish: () => true }, 'activity', 'created', { id: 'one' })
		const end = await redisTime(client.redis)
		assert.equal(await replay.seq('activity'), 1)
		// The shared topic directory outlives individual topics.
		const keys = await client.redis.keys(prefix + 'replay:*:{activity}')
		assert.ok(keys.some(key => key.includes('replay:buf:')))
		assert.ok(keys.some(key => key.includes('replay:seq:')))
		for (const key of keys) {
			const expires = await client.redis.pexpiretime(key)
			const written = expires - 3600000
			assert.ok(written >= Math.min(start, end) && written <= Math.max(start, end),
				`unexpected one-hour deadline of ${expires} for ${key}, published at ${start}..${end}`)
		}
	} finally { await client.redis.quit() }
})

test('stored recovery events follow the same organization and room policy as live reads', async () => {
	const client = createRedisClient({ url: process.env.REDIS_TEST_URL, keyPrefix: 'policy-test:' + randomUUID() + ':' })
	try {
		const replay = createReplay(client, { ttl: 30, size: 4 })
		const plugin = { hooks: { subscribe() {} } }
		const hooks = boardHooks(plugin, plugin, user => user?.tenant ?? null, localRevocation())
		for (const tenant of [null, 'acme']) {
			const prefix = tenant ? '@t/' + tenant + '/' : ''
			const own = prefix + 'audit:acme'
			const other = prefix + 'audit:globex'
			const members = prefix + 'demos:chat:private'
			const rooms = [own, other, members]
			const ws = { getUserData: () => ({ id: 'alice', org: 'acme', tenant }) }
			const events = []
			const platform = {
				publish: () => true,
				checkSubscribe: (socket, topic) => hooks.subscribe(socket, topic, {}),
				send: (_socket, channel, event, data) => events.push({ channel, event, data })
			}
			for (const topic of rooms) await replay.publish(platform, topic, 'test', { source: topic })
			const seen = Object.fromEntries(rooms.map(topic => [topic, 0]))
			await replay.resumeHook()(ws, { lastSeenSeqs: seen, platform })
			assert.deepEqual(events.filter(e => e.event === 'msg').map(e => e.data.data.source), [own])
			assert.deepEqual(events.filter(e => e.event === 'denied').map(e => e.channel).sort(),
				[other, members].map(topic => '__replay:' + topic).sort())
		}
	} finally { await client.redis.quit() }
})
