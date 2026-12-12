import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { createSessionRenewal } from '../../src/lib/server/session-renewal.js'

test('one live session renews once across tabs and closes on a definitive miss', async (t) => {
	t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 0 })
	const lookups = []
	const ended = []
	const renewal = createSessionRenewal({
		lookup: async id => {
			lookups.push(id)
			return lookups.length === 1 ? {} : null
		},
		expire: ws => ended.push(ws),
		intervalMs: 2000
	})
	t.after(() => renewal.stop())
	renewal.start()
	renewal.track('live', 'first tab')
	renewal.track('live', 'second tab')
	renewal.track(null, 'temporary visitor')
	renewal.track('gone', 'closed tab')
	renewal.untrack('gone', 'closed tab')

	t.mock.timers.tick(1000)
	assert.deepEqual(lookups, [])
	t.mock.timers.tick(1000)
	await setImmediate()
	assert.deepEqual(lookups, ['live'])
	assert.deepEqual(ended, [])
	t.mock.timers.tick(2000)
	await setImmediate()
	assert.deepEqual(lookups, ['live', 'live'])
	assert.deepEqual(ended, ['first tab', 'second tab'])
	t.mock.timers.tick(2000)
	assert.equal(lookups.length, 2)
})

test('a session-store failure retries without closing the socket', async (t) => {
	t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 0 })
	let lookups = 0
	const ended = []
	const renewal = createSessionRenewal({
		lookup: async () => {
			if (++lookups === 1) throw new Error('store unavailable')
			return {}
		},
		expire: ws => ended.push(ws),
		intervalMs: 1000
	})
	t.after(() => renewal.stop())
	renewal.start()
	renewal.track('session', 'open tab')
	t.mock.timers.tick(1000)
	await setImmediate()
	assert.equal(lookups, 1)
	t.mock.timers.tick(59_000)
	await setImmediate()
	assert.equal(lookups, 1)
	t.mock.timers.tick(1000)
	await setImmediate()
	assert.equal(lookups, 2)
	assert.deepEqual(ended, [])
})

test('the default renewal interval spreads a burst across ticks without dropping the tail', async (t) => {
	t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 0 })
	const ids = Array.from({ length: 33 }, (_, i) => String(i))
	const seen = []
	const renewal = createSessionRenewal({
		lookup: async id => { seen.push(id); return {} },
		expire: () => assert.fail('valid cookie expired')
	})
	t.after(() => renewal.stop())
	renewal.start()
	for (const id of ids) renewal.track(id, {})
	t.mock.timers.tick(20 * 60_000 - 1000)
	assert.deepEqual(seen, [])
	t.mock.timers.tick(1000)
	await setImmediate()
	assert.equal(seen.length, 32)
	t.mock.timers.tick(1000)
	await setImmediate()
	assert.equal(seen.length, ids.length)
	assert.deepEqual(new Set(seen), new Set(ids))
})
