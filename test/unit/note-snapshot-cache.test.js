import assert from 'node:assert/strict'
import test from 'node:test'
import { createNoteSnapshotCache, observeBoardNoteDelivery } from '../../src/lib/server/note-snapshot-cache.js'

test('single-flight coalesces concurrent joins and short TTL serves warm reads until expiry', async () => {
	let clock = 1_000
	const cache = createNoteSnapshotCache({ ttlMs: 150, maxBoards: 4, now: () => clock })
	let calls = 0
	let release = () => {}

	const fetchNotes = (...args) => new Promise((resolve) => {
		assert.deepEqual(args, [])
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

test('a late read cannot replace a newer snapshot after eviction or clear', async () => {
	for (const clear of [false, true]) {
		const cache = createNoteSnapshotCache({ maxBoards: 1, now: () => 1 })
		const slow = Promise.withResolvers()
		const first = cache.load('a', () => slow.promise)
		if (clear) cache.clear()
		else {
			cache.invalidate('a')
			for (const id of ['b', 'c']) {
				await cache.load(id, async () => [])
				cache.invalidate(id)
			}
		}
		await cache.load('a', async () => ['new'])
		slow.resolve(['old'])
		assert.deepEqual(await first, ['old'])
		assert.deepEqual(await cache.load('a', async () => assert.fail('unexpected reload')), ['new'])
	}
})

test('invalidation during loader startup detaches the read immediately', async () => {
	const cache = createNoteSnapshotCache()
	const first = cache.load('a', async () => {
		cache.invalidate('a')
		return ['old']
	})
	assert.deepEqual(await first, ['old'])
	assert.deepEqual(await cache.load('a', async () => ['new']), ['new'])
})

test('a detached read cannot displace a pending replacement on success or error', async () => {
	for (const reject of [false, true]) {
		const cache = createNoteSnapshotCache()
		const old = Promise.withResolvers()
		const next = Promise.withResolvers()
		const first = cache.load('a', () => old.promise)
		cache.clear()
		const current = cache.load('a', () => next.promise)
		if (reject) {
			old.reject(new Error('interrupted'))
			await assert.rejects(first, /interrupted/)
		} else {
			old.resolve([])
			await first
		}
		assert.equal(cache.load('a', async () => assert.fail('duplicate read')), current)
		next.resolve(['new'])
		assert.deepEqual(await current, ['new'])
	}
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

test('worker delivery tracks each notes scope independently and recovers only disordered rows', async () => {
	const cache = createNoteSnapshotCache({ now: () => 1 })
	const id = '12345678-1234-4123-8123-123456789abc'
	const publicTopic = `board:${id}:notes`
	const topic = `@t/acme/${publicTopic}`
	const messages = []
	const platform = {
		publish(wire, event, data, options) { return messages.push({ topic: wire, event, data, options }) },
		deliverReceived(wire, event, data, options) { return messages.push({ topic: wire, event, data, options }) },
		publishBatched(frames) { return messages.push(...frames) }
	}
	observeBoardNoteDelivery(platform, cache)
	observeBoardNoteDelivery(platform, cache)
	let reads = 0
	const load = () => cache.load(id, async () => [++reads])
	assert.deepEqual(await load(), [1])
	const moved = { note_id: 'n1', x: 10 }
	assert.equal(platform.publish(topic, 'updated', moved, { epoch: 5, seq: 12 }), 1)
	assert.deepEqual(await load(), [2])
	const layout = { positions: [['n1', 13, 14, 1]] }
	const incoming = [
		{ topic: publicTopic, event: 'arranged', data: layout, options: { epoch: 5, seq: 11 } },
		{ topic, event: 'arranged', data: layout, options: { epoch: 5, seq: 11 } },
		{ topic, event: 'updated', data: moved, options: { epoch: 5, seq: 13 } }
	]
	assert.equal(platform.publishBatched(incoming), 4)
	assert.deepEqual(await load(), [3])
	assert.equal(messages[1], incoming[0])
	assert.equal(messages[3], incoming[2])
	assert.equal(incoming[1].event, 'arranged', 'the source payload remains intact for the bus')
	const gap = messages[2]
	assert.equal(gap.event, '__realtime.gap')
	assert.equal(gap.topic, topic)
	assert.equal(gap.options.seq, false)
	assert.equal(gap.options.epoch, undefined)
	assert.equal(gap.options.relay, false)

	platform.deliverReceived(topic, 'updated', moved, { epoch: 8, seq: 1 })
	platform.deliverReceived(topic, 'updated', moved, { epoch: 8, seq: 2 })
	assert.deepEqual(messages.slice(-2).map(row => row.event), ['__realtime.gap', 'updated'])
	assert.deepEqual(await load(), [4])
	platform.deliverReceived(`board:${id}:moves`, 'set', moved, { seq: false })
	assert.deepEqual(await load(), [4])
})

test('reading ahead on join leaves ordered note deliveries intact', async () => {
	const id = '12345678-1234-4123-8123-123456789abc'
	const topic = `board:${id}:notes`
	const acme = `@t/acme/${topic}`
	const delivered = []
	const record = (wire, event, data, options) => delivered.push([wire, event, options.seq])
	const platform = {
		replay: { async read(_topic) { return { epoch: 5, seq: 13 } } },
		publish: record,
		deliverReceived: record,
		publishBatched(frames) {
			for (const { topic, event, data, options } of frames) record(topic, event, data, options)
		}
	}
	observeBoardNoteDelivery(platform, createNoteSnapshotCache())
	platform.publish(topic, 'updated', {}, { epoch: 5, seq: 10 })
	await platform.replay.read(topic)
	await platform.replay.read(acme) // No deliveries in this scope yet.
	platform.deliverReceived(topic, 'updated', {}, { epoch: 5, seq: 11 })
	platform.publishBatched([
		{ topic, event: 'arranged', options: { epoch: 5, seq: 12 } },
		{ topic: acme, event: 'updated', options: { epoch: 5, seq: 11 } }
	])
	platform.deliverReceived(topic, 'updated', {}, { epoch: 5, seq: 13 })
	platform.publish(topic, 'updated', {}, { epoch: 5, seq: 14 })
	assert.deepEqual(delivered, [
		[topic, 'updated', 10],
		[topic, 'updated', 11],
		[topic, 'arranged', 12],
		[acme, 'updated', 11],
		[topic, 'updated', 13],
		[topic, 'updated', 14]
	])
})

test('a replay reload keeps late updates from the previous epoch out of the new snapshot', async () => {
	const topic = 'board:12345678-1234-4123-8123-123456789abc:notes'
	const events = []
	const platform = {
		replay: { async read(_topic) { return { epoch: 8, seq: 1 } } },
		deliverReceived(_wire, event, _data, _cursor) { events.push(event) }
	}
	observeBoardNoteDelivery(platform, createNoteSnapshotCache())
	const deliver = (epoch, seq) => platform.deliverReceived(topic, 'updated', {}, { epoch, seq })
	deliver(5, 10)
	deliver(8, 1)
	await platform.replay.read(topic)
	deliver(5, 11)
	await platform.replay.read(topic)
	deliver(5, 12)
	deliver(8, 2)
	assert.deepEqual(events, ['updated', '__realtime.gap', '__realtime.gap', '__realtime.gap', 'updated'])
})

test('a fresh worker follows the replay epoch without treating its sequence as delivered', async () => {
	const topic = 'board:12345678-1234-4123-8123-123456789abc:notes'
	const events = []
	let head = { epoch: 5, seq: 10 }
	const platform = {
		replay: { async read(_topic) { return head } },
		deliverReceived(_wire, event, _data, _cursor) { events.push(event) }
	}
	observeBoardNoteDelivery(platform, createNoteSnapshotCache())
	const deliver = (epoch, seq) => platform.deliverReceived(topic, 'updated', {}, { epoch, seq })
	await platform.replay.read(topic)
	deliver(4, 30)
	deliver(5, 9)
	deliver(5, 10)
	deliver(8, 1)
	head = { epoch: 8, seq: 3 }
	await platform.replay.read(topic)
	deliver(8, 2)
	deliver(8, 3)
	assert.deepEqual(events, ['__realtime.gap', 'updated', 'updated', '__realtime.gap', 'updated', 'updated'])
})

test('joins share a board snapshot across scopes when replay matches delivery', async () => {
	const id = '12345678-1234-4123-8123-123456789abc'
	const topic = `board:${id}:notes`
	const scopes = [topic, `@t/acme/${topic}`, `@t/globex/${topic}`]
	const cache = createNoteSnapshotCache({ now: () => 1 })
	let head
	let loads = 0
	const platform = { publish(_wire, _event, _data, _cursor) {}, replay: { async read(_topic) { return head } } }
	observeBoardNoteDelivery(platform, cache)
	for (const seq of [1, 2]) {
		head = { seq, epoch: 5 }
		for (const wire of scopes) platform.publish(wire, 'updated', {}, head)
		for (const wire of scopes) {
			await platform.replay.read(wire)
			assert.deepEqual(await cache.load(id, async () => [++loads]), [seq])
		}
	}
})

test('a new replay head detaches pending snapshots while equal heads still share one load', async () => {
	const cache = createNoteSnapshotCache({ now: () => 1 })
	const id = '12345678-1234-4123-8123-123456789abc'
	const topic = `@t/acme/board:${id}:notes`
	let head = { seq: 1, epoch: 5 }
	let reads = 0
	const platform = {
		replay: {
			async read(wire, cursor) {
				assert.equal(wire, topic)
				assert.equal(cursor, Number.MAX_SAFE_INTEGER)
				reads++
				return head
			}
		}
	}
	observeBoardNoteDelivery(platform, cache)
	const read = async () => assert.equal(await platform.replay.read(topic, Number.MAX_SAFE_INTEGER), head)
	const pending = Promise.withResolvers()
	const fetches = []
	const fetchNotes = async () => {
		fetches.push(head)
		return fetches.length === 1 ? pending.promise : [head]
	}
	await read()
	const first = cache.load(id, fetchNotes)
	await read()
	assert.equal(cache.load(id, fetchNotes), first)
	head = { seq: 2, epoch: 5 }
	await read()
	const current = cache.load(id, fetchNotes)
	assert.notEqual(current, first)
	assert.deepEqual(await current, [head])
	pending.resolve([fetches[0]])
	assert.deepEqual(await first, [fetches[0]])
	await read()
	assert.deepEqual(await cache.load(id, fetchNotes), [head], 'the old load cannot repopulate the cache')
	head = { seq: 2, epoch: 6 }
	await read()
	assert.deepEqual(await cache.load(id, fetchNotes), [head])
	assert.equal(fetches.length, 3)
	assert.equal(reads, 5, 'each dispatcher call uses only its existing replay read')
})
