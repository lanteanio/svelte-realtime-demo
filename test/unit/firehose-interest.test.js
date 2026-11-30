import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { createFirehoseInterest } from '../../src/lib/server/firehose-interest.js'

// A stand-in for the publish-rate aggregator: subscribersOf merges this
// worker's live subjects with whatever the test says other replicas report.
// With `holding` set, a join stays in flight until the test releases it.
function harness({ breakerState = 'healthy', failActivation = 0 } = {}) {
	const remote = new Map()
	const calls = { activate: 0, deactivate: 0 }
	const errors = []
	const breaker = { state: breakerState }
	const held = []
	let clock = 0
	let subjects = () => []
	let failuresLeft = failActivation
	const h = {
		remote, calls, errors, breaker,
		holding: false,
		subjects: () => subjects(),
		release() { for (const resolve of held.splice(0)) resolve() },
		advance(ms) { clock += ms; mock.timers.tick(ms) }
	}
	h.interest = createFirehoseInterest({
		breaker,
		now: () => clock,
		onError: (error) => errors.push(error),
		createAggregator: (fromWorker) => {
			subjects = fromWorker
			return {
				async activate() {
					calls.activate++
					if (failuresLeft > 0) {
						failuresLeft--
						throw new Error('SUBSCRIBE failed')
					}
					if (h.holding) await new Promise((resolve) => held.push(resolve))
				},
				async deactivate() { calls.deactivate++ },
				subscribersOf(topic) {
					const here = subjects().find((s) => s.topic === topic)?.count ?? 0
					return here + (remote.get(topic) ?? 0)
				}
			}
		}
	})
	return h
}

const ctx = { platform: {} }
const settle = () => new Promise((resolve) => setImmediate(resolve))

function fakeTimers(t) {
	mock.timers.enable({ apis: ['setTimeout'] })
	t.after(() => mock.timers.reset())
}

test('an unwatched firehose sleeps once the aggregator has subscribed', async () => {
	const h = harness()
	const topk = h.interest.firehose('demos:topk')
	assert.equal(topk.observed(ctx), true, 'before the subscription lands the answer stays open')
	await settle()
	assert.equal(topk.observed(ctx), false)
	assert.equal(h.calls.activate, 1)
})

test('an observer on this worker or on another replica wakes it', async () => {
	const h = harness()
	const topk = h.interest.firehose('demos:topk')
	topk.observed(ctx)
	await settle()
	topk.hooks.onSubscribe(ctx, 'demos:topk:last10s')
	assert.deepEqual(h.subjects(), [{ topic: 'demos:topk', count: 1 }])
	assert.equal(topk.observed(ctx), true)
	topk.hooks.onUnsubscribe(ctx, 'demos:topk:last10s', 0)
	assert.equal(topk.observed(ctx), false)
	h.remote.set('demos:topk', 1)
	assert.equal(topk.observed(ctx), true, 'a count reported by a non-leader replica must wake the leader')
})

test('each firehose counts only its own outputs', async () => {
	const h = harness()
	const topk = h.interest.firehose('demos:topk')
	const news = h.interest.firehose('demos:news')
	topk.observed(ctx)
	await settle()
	news.hooks.onSubscribe(ctx, 'demos:news:topk:lifetime')
	assert.equal(news.observed(ctx), true)
	assert.equal(topk.observed(ctx), false)
	assert.throws(() => h.interest.firehose('demos:topk'), /already registered/)
})

test('the remaining count from onUnsubscribe replaces the local tally', async () => {
	const h = harness()
	const topk = h.interest.firehose('demos:topk')
	for (const topic of ['demos:topk:last10s', 'demos:topk:last10s', 'demos:topk:lifetime']) topk.hooks.onSubscribe(ctx, topic)
	assert.deepEqual(h.subjects(), [{ topic: 'demos:topk', count: 3 }])
	topk.hooks.onUnsubscribe(ctx, 'demos:topk:last10s', 1)
	assert.deepEqual(h.subjects(), [{ topic: 'demos:topk', count: 2 }])
	topk.hooks.onUnsubscribe(ctx, 'demos:topk:last10s', 0)
	topk.hooks.onUnsubscribe(ctx, 'demos:topk:lifetime', 0)
	assert.deepEqual(h.subjects(), [{ topic: 'demos:topk', count: 0 }])
})

test('it fails open while the Redis breaker is not healthy', async () => {
	const h = harness()
	const topk = h.interest.firehose('demos:topk')
	topk.observed(ctx)
	await settle()
	assert.equal(topk.observed(ctx), false)
	for (const state of ['broken', 'probing']) {
		h.breaker.state = state
		assert.equal(topk.observed(ctx), true, `breaker ${state}`)
	}
	h.breaker.state = 'healthy'
	assert.equal(topk.observed(ctx), false)
})

test('it fails open while the aggregator cannot subscribe, and keeps trying', async () => {
	const h = harness({ failActivation: 2 })
	const topk = h.interest.firehose('demos:topk')
	assert.equal(topk.observed(ctx), true)
	await settle()
	assert.equal(h.errors.length, 1)
	assert.equal(topk.observed(ctx), true)
	await settle()
	assert.equal(topk.observed(ctx), true)
	await settle()
	assert.equal(h.calls.activate, 3)
	assert.equal(topk.observed(ctx), false, 'once a subscription lands the gate closes again')
})

test('a worker whose last observer left stays joined for the idle period, then leaves and rejoins on the next observer', async (t) => {
	fakeTimers(t)
	const h = harness()
	const topk = h.interest.firehose('demos:topk')
	topk.hooks.onSubscribe(ctx, 'demos:topk:last10s')
	await settle()
	h.advance(60_000)
	assert.equal(h.calls.deactivate, 0, 'a worker with an observer stays')
	h.advance(5_000)
	topk.hooks.onUnsubscribe(ctx, 'demos:topk:last10s', 0)
	h.advance(5_000)
	assert.equal(h.calls.deactivate, 0, 'an idle check five seconds after the last observer left must not leave')
	h.advance(10_000)
	assert.equal(h.calls.deactivate, 1)
	topk.hooks.onSubscribe(ctx, 'demos:topk:lifetime')
	await settle()
	assert.equal(h.calls.activate, 2)
	assert.deepEqual(h.subjects(), [{ topic: 'demos:topk', count: 1 }])
})

test('a worker that left and is then asked as the leader answers yes until its rejoin lands, joins once, then reads the cluster', async (t) => {
	fakeTimers(t)
	const h = harness()
	const topk = h.interest.firehose('demos:topk')
	topk.hooks.onSubscribe(ctx, 'demos:topk:last10s')
	await settle()
	topk.hooks.onUnsubscribe(ctx, 'demos:topk:last10s', 0)
	h.advance(20_000)
	assert.equal(h.calls.deactivate, 1)

	h.holding = true
	for (let tick = 0; tick < 3; tick++) {
		assert.equal(topk.observed(ctx), true, `tick ${tick} while the rejoin is in flight`)
		h.advance(1_000)
		await settle()
	}
	assert.equal(h.calls.activate, 2, 'one rejoin however often the leader asks')
	h.release()
	await settle()
	assert.equal(topk.observed(ctx), false, 'nobody watches anywhere')
	h.remote.set('demos:topk', 2)
	assert.equal(topk.observed(ctx), true, 'a watcher on another replica wakes the rejoined leader')
})

test('the leader stays joined while it keeps asking, and leaves once it is no longer asked', async (t) => {
	fakeTimers(t)
	const h = harness()
	const topk = h.interest.firehose('demos:topk')
	for (let s = 0; s < 40; s++) {
		topk.observed(ctx)
		h.advance(1_000)
		await settle()
	}
	assert.equal(h.calls.activate, 1)
	assert.equal(h.calls.deactivate, 0, 'the leader asks every tick')
	h.advance(20_000)
	assert.equal(h.calls.deactivate, 1, 'a former leader without observers must not stay joined')
})

test('an idle check never tears down a join that is still in flight', async (t) => {
	fakeTimers(t)
	const h = harness()
	h.holding = true
	const topk = h.interest.firehose('demos:topk')
	topk.hooks.onSubscribe(ctx, 'demos:topk:last10s')
	topk.hooks.onUnsubscribe(ctx, 'demos:topk:last10s', 0)
	h.advance(30_000)
	topk.hooks.onSubscribe(ctx, 'demos:topk:lifetime')
	assert.equal(h.calls.activate, 1, 'the observer that arrives during the join shares it')
	h.release()
	await settle()
	assert.equal(h.calls.deactivate, 0)
	assert.deepEqual(h.subjects(), [{ topic: 'demos:topk', count: 1 }])
	h.advance(30_000)
	assert.equal(h.calls.deactivate, 0, 'a worker with an observer stays joined')
})
