import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { retryFive } from '../../src/lib/retry-five.js'

test('five independent sends stay in flight through a refusal and a late reply', async () => {
	const requests = []
	let current
	const send = () => {
		if (!current) {
			current = Promise.withResolvers()
			requests.push(current)
			queueMicrotask(() => { current = undefined })
		}
		return current.promise
	}
	const received = []
	let settled = 0
	let complete = false
	const run = retryFive(send, (value, index) => received.push([index, value]), () => { settled++ })
	run.then(() => { complete = true })
	await setImmediate()
	assert.equal(requests.length, 5)
	requests[2].reject(new Error('refused'))
	for (const i of [1, 0, 4]) requests[i].resolve(8)
	await setImmediate()
	assert.equal(settled, 4)
	assert.equal(complete, false)
	requests[3].resolve(8)
	const replies = await run
	assert.equal(settled, 5)
	assert.equal(replies[2].status, 'rejected')
	assert.deepEqual(received, [[1, 8], [0, 8], [4, 8], [3, 8]])
})
