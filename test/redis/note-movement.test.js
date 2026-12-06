import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { live, realtime, setCronPlatform } from 'svelte-realtime/server'
import { createTestEnv } from 'svelte-realtime/testing'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay'
import { publishToEveryScope, publishFinalToEveryScope, publishTransientToEveryScope } from '../../src/lib/server/tenants.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
const client = createRedisClient({ url: process.env.REDIS_TEST_URL })
const redis = client.redis
const monitorClient = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
after(async () => { await redis.quit(); monitorClient.disconnect() })

async function waitFor(check) {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (await check()) return
		await sleep(20)
	}
	assert.fail('condition did not become true')
}

test('transient shared movement uses one replay write and settles final positions in the other scopes', async (t) => {
	realtime({ tenant: user => user?.tenant ?? null })
	const env = createTestEnv()
	const topicFor = board => `board:${board}:notes`
	let workerPublishes = 0
	const unsequenced = []
	const platformPublish = env.platform.publish
	env.platform.publish = (topic, event, data, options) => {
		workerPublishes++
		if (options?.seq === false) unsequenced.push({ topic, event, data })
		return platformPublish.call(env.platform, topic, event, data, options)
	}
	env.platform.replay = createReplay(client, { ttl: 60, maxTopics: 100 })
	setCronPlatform(env.platform)
	env.register('notes', {
		notes: live.stream((ctx, board) => topicFor(board), async () => [], { merge: 'crud', key: 'note_id', replay: true }),
		replayAll: live((ctx, board, note) => publishToEveryScope(ctx, topicFor(board), 'updated', note)),
		transient: live((ctx, board, note) => publishTransientToEveryScope(ctx, topicFor(board), 'updated', note)),
		settle: live((ctx, board, note) => publishFinalToEveryScope(ctx, topicFor(board), 'updated', note, false))
	})
	t.after(() => { env.cleanup(); realtime({ tenant: null }) })

	let evalsha = 0
	let measuredTopic = null
	const monitor = await monitorClient.monitor()
	monitor.on('monitor', (_time, args) => {
		if (measuredTopic && args[0]?.toLowerCase() === 'evalsha' && args.some(arg => String(arg).includes(measuredTopic))) evalsha++
	})
	t.after(() => { monitor.disconnect() })

	for (const writerTenant of [null, 'acme']) {
		const board = `movement-${crypto.randomUUID()}-${writerTenant ?? 'public'}`
		const topic = topicFor(board)
		measuredTopic = topic
		const scopes = [null, 'acme', 'globex']
		const observers = scopes.map(tenant => env.connect({ id: `observer-${tenant}`, tenant }))
		const subscriptions = observers.map(observer => observer.subscribe('notes/notes', board))
		await Promise.all(subscriptions.map(subscription => subscription.waitFor(value => Array.isArray(value))))
		const writer = env.connect({ id: 'writer', tenant: writerTenant })
		workerPublishes = 0
		await writer.call('notes/replayAll', board, { note_id: 'note', x: 0, y: 0 })
		await waitFor(async () => {
			if (workerPublishes !== 3) return false
			for (const scope of scopes) {
				const wireTopic = scope ? `@t/${scope}/${topic}` : topic
				if (await env.platform.replay.seq(wireTopic) !== 1) return false
			}
			return true
		})
		for (const subscription of subscriptions) subscription.events.length = 0
		workerPublishes = 0
		unsequenced.length = 0
		evalsha = 0

		await writer.call('notes/transient', board, { note_id: 'note', x: 100, y: 200 })
		await writer.call('notes/transient', board, { note_id: 'note', x: 110, y: 220 })
		await waitFor(() => workerPublishes === 6)
		assert.equal(evalsha, 2, 'each transient move replays only the writer scope')
		assert.equal(unsequenced.length, 4, 'both other scopes receive both live-only positions')
		assert.ok(unsequenced.every(call => call.topic.endsWith(topic)))

		await writer.call('notes/settle', board, { note_id: 'note', x: 110, y: 220 })
		await waitFor(() => workerPublishes === 8 && evalsha === 4)
		const expectedUpdates = scopes.map(scope => scope === writerTenant ? 2 : 3)
		assert.deepEqual(subscriptions.map(subscription => subscription.events.filter(event => event.event === 'updated').length), expectedUpdates)
		for (const scope of scopes) {
			const wireTopic = scope ? `@t/${scope}/${topic}` : topic
			const replayed = await env.platform.replay.since(wireTopic, 0)
			assert.equal(replayed.at(-1).data.x, 110)
			assert.equal(replayed.at(-1).data.y, 220)
		}
		for (const observer of observers) observer.disconnect()
		writer.disconnect()
	}
})
