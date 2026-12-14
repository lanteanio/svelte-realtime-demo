import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writable } from 'svelte/store'
import { boardNotes } from '../../src/lib/client/board-notes.js'

test('boardNotes forwards error and status stores from the underlying stream', () => {
	const data = writable(undefined)
	const error = writable(null)
	const status = writable('connecting')
	const stream = {
		subscribe: data.subscribe,
		hydrate: (rows) => data.set(rows),
		error,
		status
	}

	const wrapped = boardNotes(/** @type {any} */ (stream))
	assert.equal(wrapped.error, error)
	assert.equal(wrapped.status, status)

	let seenError = null
	let seenRows = 'unset'
	const offErr = wrapped.error.subscribe((v) => { seenError = v })
	const offRows = wrapped.subscribe((v) => { seenRows = v })

	assert.equal(seenRows, undefined)
	const failure = { code: 'RATE_LIMITED', message: 'Retry in 5s' }
	error.set(failure)
	assert.deepEqual(seenError, failure)

	data.set([{ note_id: 'n1', board_id: 'b1', x: 1, y: 2 }])
	assert.deepEqual(seenRows, [{ note_id: 'n1', board_id: 'b1', x: 1, y: 2 }])

	offErr()
	offRows()
})
