import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay'
import { boardHooks, localRevocation } from '../helpers/board-observer.js'

if (!process.env.REDIS_TEST_URL) throw new Error('An isolated test Redis is required')

test('stored recovery events follow the same organization and room policy as live reads', async () => {
	const client = createRedisClient({ url: process.env.REDIS_TEST_URL })
	const replay = createReplay(client, { prefix: 'policy-test:' + randomUUID() + ':', ttl: 30, size: 4 })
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
