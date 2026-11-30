import assert from 'node:assert/strict'
import test from 'node:test'
import { createRecentHashes } from '../../src/lib/server/recent-hashes.js'

test('the window never holds more than its capacity, however many hashes it sees', () => {
	const recent = createRecentHashes(100)
	for (let i = 0; i < 10_000; i++) assert.equal(recent.remember(`hash-${i}`), true)
	assert.equal(recent.size, 100)
	// The newest hundred are still known; the first one has been dropped.
	assert.equal(recent.remember('hash-9999'), false)
	assert.equal(recent.remember('hash-0'), true)
})

test('seeing a hash again makes it the newest, so the oldest unseen one leaves first', () => {
	const recent = createRecentHashes(3)
	for (const hash of ['a', 'b', 'c']) recent.remember(hash)
	assert.equal(recent.remember('a'), false)
	recent.remember('d')
	assert.equal(recent.remember('b'), true, 'b was the oldest and was dropped')
	assert.equal(recent.remember('a'), false, 'a was refreshed and kept')
})

test('clear empties the window and capacity must be a positive integer', () => {
	const recent = createRecentHashes(2)
	recent.remember('a')
	recent.clear()
	assert.equal(recent.size, 0)
	for (const capacity of [0, -1, 1.5, Number.NaN]) assert.throws(() => createRecentHashes(capacity), TypeError)
})
