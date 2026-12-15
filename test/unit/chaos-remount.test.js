import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as chaosState from '../../src/lib/server/chaos-state.js'
import { evalModule } from '../helpers/gallery-module.js'

const chaos = await evalModule('../../src/live/demos/chaos.js', {
	...chaosState,
	live: Object.assign(handler => handler, { stream: (_topic, load, options) => ({ load, ...options }) }),
	TOPICS: { demoChaosTick: id => `demos:chaos:tick:${id}` }
})

test('a returning chaos subscriber can recover the opening without advancing the shared run', async t => {
	t.mock.timers.enable({ apis: ['setInterval'] })
	const sent = []
	const ctx = {
		user: { id: 'alice' },
		platform: { publish: (_topic, _event, tick) => sent.push(tick) },
		publish() {}
	}
	const first = { ...ctx, ws: {} }, second = { ...ctx, ws: {} }
	await chaos.chaosTicks.load(first)
	await chaos.chaosTicks.load(second)
	const { runId } = await chaos.startChaos(ctx, { seed: 7777, dropRate: 0.5 })
	const opening = () => sent.slice(0, 60).map(tick => ({ ...tick, ts: null }))
	t.mock.timers.tick(800)
	assert.equal(sent.length, 8)
	const early = await chaos.myChaosState(ctx)
	assert.ok('openingDecisions' in early)
	assert.deepEqual(early.openingDecisions, opening())

	chaos.chaosTicks.onUnsubscribe(first)
	t.mock.timers.tick(6000)
	await chaos.chaosTicks.load(first)
	assert.equal(sent.length, 68)
	const restored = await chaos.myChaosState(ctx)
	assert.deepEqual(restored, {
		id: ctx.user.id, running: true, runId, seed: 7777, dropRate: 0.5,
		tickN: 68, deliveredN: sent.filter(tick => !tick.dropped).length,
		openingDecisions: opening()
	})
	assert.equal(early.openingDecisions.length, 8)
	assert.deepEqual(await chaos.myChaosState(ctx), restored)
	t.mock.timers.tick(100)
	assert.equal(sent.at(-1).tickN, 69)
	chaosState.onClose(first.ws)
	chaosState.onClose(second.ws)
	assert.deepEqual(await chaos.myChaosState(ctx), { id: ctx.user.id, running: false })
	t.mock.timers.tick(500)
	assert.equal(sent.length, 69)

	// No state reads this time. The same seed must send the same rolls.
	const rolls = sent.map(tick => tick.roll)
	sent.length = 0
	await chaos.startChaos(ctx, { seed: 7777, dropRate: 0.5 })
	t.mock.timers.tick(6900)
	assert.deepEqual(sent.map(tick => tick.roll), rolls)
	await chaos.stopChaos(ctx)
	assert.equal((await chaos.myChaosState(ctx)).running, false)
})

test('a late stop leaves the replacement running and only its own stop reaches subscribed tabs', async t => {
	t.mock.timers.enable({ apis: ['setInterval'] })
	const tab = () => {
		const received = []
		return {
			user: { id: 'alice' },
			platform: { publish() {} },
			publish() {},
			received,
			ws: { send: frame => received.push(JSON.parse(frame)) }
		}
	}
	const first = tab(), late = tab(), left = tab()
	for (const ctx of [first, late, left]) t.after(() => chaosState.onClose(ctx.ws))
	await chaos.chaosTicks.load(first)
	const old = await chaos.startChaos(first, { seed: 7777, dropRate: 0.5 })
	t.mock.timers.tick(500)
	await chaos.chaosTicks.load(late)
	await chaos.chaosTicks.load(left)
	chaos.chaosTicks.onUnsubscribe(left)
	const current = await chaos.startChaos(late, { seed: 42, dropRate: 0.1 })
	await chaos.stopChaos(first, old.runId)
	t.mock.timers.tick(100)
	const snapshot = await chaos.myChaosState(first)
	assert.ok('runId' in snapshot)
	assert.equal(snapshot.runId, current.runId)
	assert.equal(snapshot.tickN, 1)
	assert.deepEqual(first.received, [])
	assert.deepEqual(late.received, [])
	await chaos.stopChaos(late, current.runId)
	await chaos.stopChaos(first, current.runId)
	assert.equal((await chaos.myChaosState(first)).running, false)
	assert.deepEqual(first.received, [{ topic: 'demos:chaos:run', event: 'stopped', data: { runId: current.runId } }])
	assert.deepEqual(late.received, first.received)
	assert.deepEqual(left.received, [])
})
