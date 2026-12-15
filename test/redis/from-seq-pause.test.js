import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { live } from 'svelte-realtime/server'
import { aggregator, redis, replay } from '../fixtures/from-seq-redis.js'

test('one paused visitor can outgrow both histories and leaving the page stops the ticker', async t => {
	t.after(async () => {
		await aggregator?.deactivate()
		await redis.quit()
	})
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() })

	// Capture the registered lifecycle hooks and delta reader. Drive the cron
	// by hand so the 201-second gap needs no wall-clock wait.
	const streams = new Map()
	const stream = live.stream
	t.mock.method(live, 'stream', (topic, load, options) => {
		const handler = stream(topic, load, options)
		streams.set(handler, { topic, ...options })
		return handler
	})
	const fixture = new URL('../fixtures/from-seq-redis.js', import.meta.url).href
	const hooks = registerHooks({ resolve(specifier, context, next) {
		if (specifier === '$lib/server/redis' || specifier === 'svelte-adapter-uws-extensions/redis/publish-rate') {
			return { url: fixture, shortCircuit: true }
		}
		if (specifier.startsWith('$lib/server/')) return { url: new URL('../../src/' + specifier.slice(1) + '.js', import.meta.url).href, shortCircuit: true }
		return next(specifier, context)
	} })
	let demo
	try { demo = await import('../../src/live/demos/from-seq.js') }
	finally { hooks.deregister() }

	const settings = streams.get(demo.fromSeqSettings)
	const events = streams.get(demo.eventStream)
	const fast = streams.get(demo.eventStreamFast)
	const ctx = { platform: { pressure: {}, publish: () => false }, publish() {}, tenant: () => ctx }
	async function advance(seconds) {
		for (let i = 0; i < seconds; i++) {
			t.mock.timers.tick(1000)
			await demo.tickEvents(ctx)
		}
	}

	await advance(1)
	await aggregator.activate(ctx.platform)
	await advance(3)
	assert.equal(await replay.seq(events.topic), 2, 'only the two warmup ticks run before a visit')
	assert.deepEqual(await demo.myFromSeqState(), { storeRetain: 200, recentWindow: 20 })
	assert.deepEqual(await demo.fromSeqSettings(), await demo.myFromSeqState())
	settings.onSubscribe(ctx, settings.topic)
	events.onSubscribe(ctx, events.topic)
	await advance(1)
	const cursor = await replay.read(events.topic, 0)
	const since = (await demo.eventStreamFast()).at(-1).seq
	events.onUnsubscribe(ctx, events.topic, 0)

	await advance(200)
	const read = () => replay.read(events.topic, cursor.seq, cursor.epoch)
	const buffered = await read()
	assert.equal(buffered.seq - cursor.seq, 200)
	assert.equal(buffered.complete, true)
	assert.equal(buffered.events.length, 200)
	assert.ok(buffered.events.every(row => row.data.tier === 'replay'))
	const durable = await fast.delta.fromSeq(since)
	assert.equal(durable.length, 200)
	assert.ok(durable.every(row => row.data.tier === 'fromSeq'))

	await advance(1)
	const overrun = await read()
	assert.equal(overrun.seq - cursor.seq, 201)
	assert.equal(overrun.complete, false)
	assert.equal(await fast.delta.fromSeq(since), null)
	for (const load of [demo.eventStream, demo.eventStreamFast]) {
		const recent = await load()
		assert.equal(recent.length, 20)
		assert.ok(recent.every(row => row.tier === 'rehydrate'))
	}

	settings.onUnsubscribe(ctx, settings.topic, 0)
	t.mock.timers.tick(88_000)
	await advance(1)
	const last = await replay.seq(events.topic)
	assert.equal(last, overrun.seq + 1, 'disconnect grace still covers 89 seconds')
	await advance(2)
	assert.equal(await replay.seq(events.topic), last, 'the ticker sleeps at 90 seconds')
	assert.equal((await demo.eventStreamFast()).at(-1).seq, since + 202)
})
