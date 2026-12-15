import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { onClose, trackSubscriber, untrackSubscriber } from '../../src/lib/server/chaos-state.js'

const hooks = registerHooks({ resolve(specifier, context, next) {
	if (specifier === 'svelte-realtime/server') return { url: new URL('../fixtures/handler-boundaries.js', import.meta.url).href, shortCircuit: true }
	if (specifier.startsWith('$lib/server/')) return { url: new URL('../../src/' + specifier.slice(1) + '.js', import.meta.url).href, shortCircuit: true }
	return next(specifier, context)
} })
let chaos
try {
	chaos = await import('../../src/live/demos/chaos.js')
} finally { hooks.deregister() }

test('a returning chaos subscriber can recover the opening without advancing the shared run', async t => {
	t.mock.timers.enable({ apis: ['setInterval'] })
	const sent = []
	const ctx = {
		user: { id: 'alice' },
		platform: { publish: (_topic, _event, tick) => sent.push(tick) },
		publish() {}
	}
	const first = {}, second = {}
	trackSubscriber(first, ctx.user.id)
	trackSubscriber(second, ctx.user.id)
	const { runId } = await chaos.startChaos(ctx, { seed: 7777, dropRate: 0.5 })
	const opening = () => sent.slice(0, 60).map(tick => ({ ...tick, ts: null }))
	t.mock.timers.tick(800)
	assert.equal(sent.length, 8)
	const early = await chaos.myChaosState(ctx)
	assert.deepEqual(early.openingDecisions, opening())

	untrackSubscriber(first, ctx.user.id)
	t.mock.timers.tick(6000)
	trackSubscriber(first, ctx.user.id)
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
	onClose(first)
	onClose(second)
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
})
