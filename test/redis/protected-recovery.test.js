import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay'
import { createDemoReplay } from '../../src/lib/server/demo-replay.js'
import { createRealtimeBreaker } from '../../src/lib/server/redis-breakers.js'
import { boardHooks, localRevocation } from '../helpers/board-observer.js'

if (!process.env.REDIS_TEST_URL) throw new Error('An isolated test Redis is required')

test('the configured replay history and cursor expire after an idle hour', async () => {
	const prefix = 'demo-replay:' + randomUUID() + ':'
	const client = createRedisClient({ url: process.env.REDIS_TEST_URL, keyPrefix: prefix })
	try {
		const replay = createDemoReplay(client, createRealtimeBreaker())
		const start = Date.now()
		await replay.publish({ publish: () => true }, 'activity', 'created', { id: 'one' })
		assert.equal(await replay.seq('activity'), 1)
		// The shared topic directory outlives individual topics.
		const keys = await client.redis.keys(prefix + 'replay:*:{activity}')
		assert.ok(keys.some(key => key.includes('replay:buf:')))
		assert.ok(keys.some(key => key.includes('replay:seq:')))
		for (const key of keys) {
			const ttl = await client.redis.pttl(key)
			assert.ok(ttl > 0 && ttl <= 3600000 && ttl >= 3600000 - (Date.now() - start) - 10,
				`unexpected lifetime of ${ttl} ms for ${key}`)
		}
	} finally { await client.redis.quit() }
})

test('stored recovery events follow the same organization and room policy as live reads', async () => {
	const client = createRedisClient({ url: process.env.REDIS_TEST_URL, keyPrefix: 'policy-test:' + randomUUID() + ':' })
	const replay = createReplay(client, { ttl: 30, size: 4 })
	const plugin = { hooks: { subscribe() {} } }
	const hooks = boardHooks(plugin, plugin, user => user?.tenant ?? null, localRevocation())
	try {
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
