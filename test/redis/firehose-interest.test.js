import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createPublishRateAggregator } from 'svelte-adapter-uws-extensions/redis/publish-rate'
import { createFirehoseInterest } from '../../src/lib/server/firehose-interest.js'

test('the leader stops a firehose when a remote observer disappears without a leave', async (t) => {
	if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
	const redis = createRedisClient({ url: process.env.REDIS_TEST_URL, autoShutdown: false })
	const channel = 'test:interest:' + crypto.randomUUID()
	const ctx = { platform: { pressure: {} } }
	const topic = 'demos:news'
	const options = {
		channel, publishInterval: 100, staleAfter: 500, topicPublishRatePerSec: false,
		platformContract: { schemaVersion: 1, adapter: 'test', members: { pressure: { kind: 'object', context: 'worker' } } }
	}
	let local
	const leader = createFirehoseInterest({
		breaker: { state: 'healthy' },
		createAggregator: subjects => (local = createPublishRateAggregator(redis, { ...options, subjects }))
	}).firehose(topic)
	const peer = createPublishRateAggregator(redis, { ...options, subjects: () => [{ topic, count: 1 }] })
	t.after(async () => {
		await Promise.all([peer.deactivate(), local.deactivate()])
		await redis.quit()
	})
	async function waitFor(wanted) {
		const deadline = performance.now() + 5000
		while (leader.observed(ctx) !== wanted && performance.now() < deadline) await delay(25)
		assert.equal(leader.observed(ctx), wanted)
	}
	await waitFor(false)
	await peer.activate(ctx.platform)
	await waitFor(true)
	// Stop heartbeats without broadcasting a zero. The last report still
	// counts until the leader's own clock expires it.
	await peer.deactivate()
	assert.equal(leader.observed(ctx), true)
	await waitFor(false)
	await peer.activate(ctx.platform)
	await waitFor(true)
})
