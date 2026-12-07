import assert from 'node:assert/strict'
import test from 'node:test'
import { createNoteSnapshotCache } from '../../src/lib/server/note-snapshot-cache.js'

test('single-flight coalesces concurrent joins and short TTL serves warm reads until expiry', async () => {
	let clock = 1_000
	const cache = createNoteSnapshotCache({ ttlMs: 150, maxBoards: 4, now: () => clock })
	let calls = 0
	let release = () => {}

	const fetchNotes = () => new Promise((resolve) => {
		calls++
		release = () => resolve([{ note_id: 'n1', version: calls }])
	})

	const batch = Array.from({ length: 100 }, () => cache.load('board-1', fetchNotes))
	assert.equal(calls, 1)
	release()
	const settled = await Promise.all(batch)
	assert.equal(settled.length, 100)
	assert.ok(settled.every(rows => rows[0].version === 1))

	clock += 100
	const warm = await cache.load('board-1', fetchNotes)
	assert.equal(calls, 1)
	assert.equal(warm[0].version, 1)

	clock += 60
	const expired = cache.load('board-1', fetchNotes)
	assert.equal(calls, 2)
	release()
	assert.equal((await expired)[0].version, 2)
})

test('invalidation during an in-flight load prevents stale snapshot caching and starts a fresh query', async () => {
	const cache = createNoteSnapshotCache({ ttlMs: 500 })
	const resolvers = []
	let calls = 0
	const fetchNotes = () => new Promise((resolve) => {
		const id = ++calls
		resolvers.push(() => resolve([{ version: id }]))
	})

	const first = cache.load('b1', fetchNotes)
	cache.invalidate('b1')
	const second = cache.load('b1', fetchNotes)
	assert.equal(calls, 2)

	resolvers[0]()
	assert.equal((await first)[0].version, 1)
	resolvers[1]()
	assert.equal((await second)[0].version, 2)

	const cached = await cache.load('b1', fetchNotes)
	assert.equal(calls, 2)
	assert.equal(cached[0].version, 2)
})

test('invalidateTopic invalidates public and tenant notes topics while ignoring move topics', async () => {
	const cache = createNoteSnapshotCache({ ttlMs: 500 })
	const id = '12345678-1234-4123-8123-123456789abc'
	let calls = 0
	const fetchNotes = async () => [{ version: ++calls }]

	await cache.load(id, fetchNotes)
	cache.invalidateTopic(`board:${id}:moves`)
	cache.invalidateTopic(`@t/acme/board:${id}:moves`)
	assert.equal((await cache.load(id, fetchNotes))[0].version, 1, 'moves topic leaves snapshot warm')

	cache.invalidateTopic(`@t/acme/board:${id}:notes`)
	assert.equal((await cache.load(id, fetchNotes))[0].version, 2, 'tenant notes topic invalidates snapshot')

	cache.invalidateTopic(`board:${id}:notes`)
	assert.equal((await cache.load(id, fetchNotes))[0].version, 3, 'public notes topic invalidates snapshot')
})

test('failed fetches do not poison the cache and maxBoards bounds memory', async () => {
	const cache = createNoteSnapshotCache({ ttlMs: 500, maxBoards: 2 })
	let fail = true
	await assert.rejects(cache.load('b1', async () => {
		if (fail) { fail = false; throw new Error('boom') }
		return [{ ok: true }]
	}), /boom/)
	assert.deepEqual(await cache.load('b1', async () => [{ ok: true }]), [{ ok: true }])

	let b1Reads = 0
	await cache.load('b2', async () => ['b2'])
	await cache.load('b3', async () => ['b3'])
	await cache.load('b1', async () => { b1Reads++; return ['b1-evicted'] })
	assert.equal(b1Reads, 1, 'oldest board was evicted at maxBoards')
})

test('invalidate clears both snapshots and inflight entries and bypassTtl still coalesces concurrent joins', async () => {
	const cache = createNoteSnapshotCache({ ttlMs: 500 })
	let calls = 0
	const resolvers = []
	const fetchNotes = () => new Promise((resolve) => {
		const id = ++calls
		resolvers.push(() => resolve([{ version: id }]))
	})

	// Populate warm snapshot first.
	const initial = cache.load('b1', fetchNotes)
	resolvers[0]()
	assert.equal((await initial)[0].version, 1)

	// bypassTtl drops the warm snapshot and coalesces concurrent callers onto one query.
	const bypassA = cache.load('b1', fetchNotes, { bypassTtl: true })
	const bypassB = cache.load('b1', fetchNotes, { bypassTtl: true })
	assert.equal(calls, 2, 'concurrent bypassTtl callers share one in-flight query')

	// Invalidate while in-flight, then verify a fresh join does NOT attach to the old promise.
	cache.invalidate('b1')
	const afterInvalidate = cache.load('b1', fetchNotes)
	assert.equal(calls, 3, 'invalidate cleared inflight so a new join starts a fresh query')
	resolvers[1]()
	resolvers[2]()
	assert.equal((await bypassA)[0].version, 2)
	assert.equal((await bypassB)[0].version, 2)
	assert.equal((await afterInvalidate)[0].version, 3)
})
