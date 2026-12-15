import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startNoteCountdown } from '../../src/lib/client/board-rate-limit.js'

test('the notes countdown uses the server delay and expires at the deadline', t => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
	const values = []
	startNoteCountdown({ code: 'RATE_LIMITED', message: 'Retry in 4s', retryAfter: 1150 }, value => values.push(value))
	assert.deepEqual(values, [2])
	t.mock.timers.tick(150)
	assert.deepEqual(values, [2, 1])
	t.mock.timers.tick(1000)
	t.mock.timers.tick(5000)
	assert.deepEqual(values, [2, 1, 0])
})

test('replacing a notes error cancels its countdown and restores ordinary errors', t => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
	const values = []
	const update = value => values.push(value)
	const stop = startNoteCountdown({ code: 'RATE_LIMITED', message: 'Shared request limit. Retry in 8s.' }, update)
	t.mock.timers.tick(1000)
	assert.deepEqual(values, [8, 7])
	stop()
	for (const error of [
		{ code: 'INTERNAL_ERROR', message: 'Retry later.' },
		{ code: 'SERVICE_UNAVAILABLE', message: 'Retry in 3s', retryAfter: 3000 },
		{ code: 'RATE_LIMITED', message: 'Retry shortly.' },
		{ code: 'RATE_LIMITED', message: 'Retry in 0s' },
		null
	]) {
		assert.equal(startNoteCountdown(error, update), undefined)
		assert.equal(values.at(-1), null)
	}
	t.mock.timers.tick(10_000)
	assert.deepEqual(values, [8, 7, null, null, null, null, null])
})
