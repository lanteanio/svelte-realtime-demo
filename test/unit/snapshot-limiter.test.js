import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSnapshotLimiter } from '../../src/lib/server/snapshot-limiter.js'

test('snapshot limiter allows a 100-board gallery reconnect burst without dropping frames', () => {
	let clock = 1_000
	const limiter = createSnapshotLimiter({ now: () => clock })
	const ws = {}

	for (let i = 0; i < 100; i++) {
		const topic = `board:${i}:presence`
		assert.equal(limiter.allow(ws, 'presence-snapshot', topic), true, `presence burst board ${i}`)
		assert.equal(limiter.allow(ws, 'cursor-snapshot', topic), true, `cursor burst board ${i}`)
	}
})

test('snapshot limiter blocks single-topic flood within cooldown and refills after cooldown', () => {
	let clock = 10_000
	const limiter = createSnapshotLimiter({ cooldownMs: 250, now: () => clock })
	const ws = {}

	assert.equal(limiter.allow(ws, 'presence-snapshot', 'board:1'), true)
	assert.equal(limiter.allow(ws, 'presence-snapshot', 'board:1'), false)
	// Same topic but different snapshot type is tracked independently.
	assert.equal(limiter.allow(ws, 'cursor-snapshot', 'board:1'), true)

	clock += 249
	assert.equal(limiter.allow(ws, 'presence-snapshot', 'board:1'), false)
	clock += 1
	assert.equal(limiter.allow(ws, 'presence-snapshot', 'board:1'), true)
})

test('snapshot limiter bounds sustained distinct-topic flood via token bucket', () => {
	let clock = 20_000
	const limiter = createSnapshotLimiter({ burst: 5, refillPerSec: 2, now: () => clock })
	const ws = {}

	for (let i = 0; i < 5; i++) {
		assert.equal(limiter.allow(ws, 'presence-snapshot', `board:${i}`), true)
	}
	assert.equal(limiter.allow(ws, 'presence-snapshot', 'board:5'), false)

	// Refill 1 token after 500ms at 2/s.
	clock += 500
	assert.equal(limiter.allow(ws, 'presence-snapshot', 'board:5'), true)
	assert.equal(limiter.allow(ws, 'presence-snapshot', 'board:6'), false)
})

test('snapshot limiter rejects oversized topics and non-finite clock values', () => {
	const limiter = createSnapshotLimiter({ now: () => 100 })
	const ws = {}
	assert.equal(limiter.allow(ws, 'presence-snapshot', ''), false)
	assert.equal(limiter.allow(ws, 'presence-snapshot', 'x'.repeat(513)), false)
	assert.equal(limiter.allow(ws, 'presence-snapshot', 'x'.repeat(512)), true)

	const badClock = createSnapshotLimiter({ now: () => Number.NaN })
	assert.equal(badClock.allow(ws, 'presence-snapshot', 'board:1'), false)
})
