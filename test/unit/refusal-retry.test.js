import assert from 'node:assert/strict'
import { test } from 'node:test'
import { get, writable } from 'svelte/store'
import {
	MAX_RETRY_MS,
	MIN_RETRY_MS,
	RETRY_JITTER_MS,
	isTemporaryRefusal,
	refusalDelay,
	retryRefusedStream
} from '../../src/lib/refusal-retry.js'

// The stream store's contract as the helper relies on it: the first
// subscriber attaches, the last one to leave detaches, and a failure sets the
// error before the phase.
function fakeStream() {
	const value = writable(/** @type {any} */ (undefined))
	const error = writable(/** @type {any} */ (null))
	const phase = writable('initialized')
	const status = writable('loading')
	const state = { subscribers: 0, attaches: 0 }
	return {
		state,
		error,
		phase,
		status,
		subscribe(/** @type {(value: any) => void} */ run) {
			if (state.subscribers++ === 0) {
				state.attaches++
				phase.set('attaching')
			}
			const stop = value.subscribe(run)
			return () => {
				stop()
				if (--state.subscribers === 0) phase.set('detached')
			}
		},
		fail(/** @type {any} */ refusal) {
			error.set(refusal)
			phase.set('failed')
		},
		load(/** @type {any} */ data) {
			error.set(null)
			value.set(data)
			phase.set('attached')
		}
	}
}

test('temporary refusals are the ones a later attempt can pass without anything else changing', () => {
	for (const code of ['SERVICE_UNAVAILABLE', 'RATE_LIMITED', 'OVERLOADED', 'TIMEOUT']) {
		assert.equal(isTemporaryRefusal({ code }), true, code)
	}
	for (const error of [{ code: 'FORBIDDEN' }, { code: 'UNAUTHENTICATED' }, { code: 'CONNECTION_CLOSED' }, null, undefined]) {
		assert.equal(isTemporaryRefusal(error), false, String(error?.code))
	}
})

test('the delay honours the server cooldown inside one second and a minute, plus jitter', () => {
	assert.equal(refusalDelay({ retryAfter: 1500 }, 5, () => 0), 1500)
	assert.equal(refusalDelay({ retryAfter: 1500 }, 0, () => 0.5), 1500 + RETRY_JITTER_MS / 2)
	assert.equal(refusalDelay({ retryAfter: 10 }, 0, () => 0), MIN_RETRY_MS)
	assert.equal(refusalDelay({ retryAfter: 10 * 60_000 }, 0, () => 0), MAX_RETRY_MS)
	assert.equal(refusalDelay({ retryAfter: 0 }, 3, () => 0), MIN_RETRY_MS)
})

test('without a usable server cooldown the delay doubles from one second and stops at a minute', () => {
	const delays = [0, 1, 2, 3, 4, 5, 6, 7, 40].map(attempt => refusalDelay({ code: 'TIMEOUT' }, attempt, () => 0))
	assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000])
	for (const retryAfter of [-1, Number.NaN, Infinity, '30000']) {
		assert.equal(refusalDelay({ retryAfter }, 1, () => 0), 2000, String(retryAfter))
	}
})

test('a refused stream is released for the cooldown and subscribed again after it', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const stream = fakeStream()
	const store = retryRefusedStream(stream)
	const seen = []
	const stop = store.subscribe(value => seen.push(value))
	assert.equal(stream.state.attaches, 1)

	stream.fail({ code: 'SERVICE_UNAVAILABLE', retryAfter: 5000 })
	assert.equal(stream.state.subscribers, 0, 'the last subscriber leaves so the next one asks the server again')
	assert.equal(get(store.error).code, 'SERVICE_UNAVAILABLE', 'the refusal stays readable during the cooldown')
	t.mock.timers.tick(4999)
	assert.equal(stream.state.attaches, 1, 'no attempt inside the server cooldown')
	t.mock.timers.tick(RETRY_JITTER_MS + 1)
	assert.equal(stream.state.attaches, 2)
	stream.load(7)
	assert.deepEqual(seen, [undefined, 7])

	// A refusal after a success starts the backoff over.
	stream.fail({ code: 'TIMEOUT' })
	t.mock.timers.tick(MIN_RETRY_MS + RETRY_JITTER_MS)
	assert.equal(stream.state.attaches, 3)
	stop()
	assert.equal(stream.state.subscribers, 0)
})

test('consecutive refusals back off, and a refusal that will not pass is left alone', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const stream = fakeStream()
	const stop = retryRefusedStream(stream).subscribe(() => {})
	stream.fail({ code: 'RATE_LIMITED' })
	t.mock.timers.tick(MIN_RETRY_MS + RETRY_JITTER_MS)
	assert.equal(stream.state.attaches, 2)
	stream.fail({ code: 'RATE_LIMITED' })
	t.mock.timers.tick(2 * MIN_RETRY_MS - 1)
	assert.equal(stream.state.attaches, 2, 'the second wait is twice the first')
	t.mock.timers.tick(RETRY_JITTER_MS + 1)
	assert.equal(stream.state.attaches, 3)

	stream.fail({ code: 'FORBIDDEN' })
	t.mock.timers.tick(MAX_RETRY_MS + RETRY_JITTER_MS)
	assert.equal(stream.state.attaches, 3)
	assert.equal(stream.state.subscribers, 1, 'the failed stream keeps its subscriber')
	stop()
})

test('leaving during a cooldown cancels the next attempt', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const stream = fakeStream()
	const stop = retryRefusedStream(stream).subscribe(() => {})
	stream.fail({ code: 'SERVICE_UNAVAILABLE', retryAfter: 1000 })
	stop()
	t.mock.timers.tick(MAX_RETRY_MS + RETRY_JITTER_MS)
	assert.equal(stream.state.attaches, 1)
	assert.equal(stream.state.subscribers, 0)
})
