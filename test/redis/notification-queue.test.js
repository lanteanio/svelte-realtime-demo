import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { NOTIFICATION_QUEUE_LIMITS, createNotificationQueue } from '../../src/lib/server/notification-queue.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
// Two connections stand in for two replicas sharing one Redis.
const replicaA = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const replicaB = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const prefixes = []
after(async () => {
	for (const prefix of prefixes) await replicaA.del(prefix, `${prefix}:due`, `${prefix}:senders`, `${prefix}:owners`)
	await Promise.all([replicaA.quit(), replicaB.quit()])
})

function queues() {
	const prefix = `notification-test:${randomUUID()}`
	prefixes.push(prefix)
	return { prefix, a: createNotificationQueue(replicaA, prefix), b: createNotificationQueue(replicaB, prefix) }
}

function entry(fromUserId, fireAt = Date.now() + 60_000) {
	return {
		id: randomUUID(), fromUserId, fromUserName: 'Sender', fromUserColor: '#112233',
		toUserId: randomUUID(), toUserName: 'Recipient', text: 'Hello', fireAt
	}
}

test('concurrent senders on two replicas cannot exceed the queue cap', async () => {
	const { prefix, a, b } = queues()
	const outcomes = await Promise.all(Array.from({ length: 400 }, (_, i) => (i % 2 ? a : b).enqueue(entry(randomUUID()))))
	assert.equal(outcomes.filter((outcome) => outcome === 'OK').length, NOTIFICATION_QUEUE_LIMITS.entries)
	assert.equal(outcomes.filter((outcome) => outcome === 'QUEUE_FULL').length, 400 - NOTIFICATION_QUEUE_LIMITS.entries)
	assert.equal(await replicaA.hlen(prefix), NOTIFICATION_QUEUE_LIMITS.entries)
	assert.equal(await replicaA.zcard(`${prefix}:due`), NOTIFICATION_QUEUE_LIMITS.entries)
})

test('one sender racing on two replicas cannot exceed its own cap', async () => {
	const { a, b } = queues()
	const sender = randomUUID()
	const outcomes = await Promise.all(Array.from({ length: 50 }, (_, i) => (i % 2 ? a : b).enqueue(entry(sender))))
	assert.equal(outcomes.filter((outcome) => outcome === 'OK').length, NOTIFICATION_QUEUE_LIMITS.perSender)
	assert.equal(outcomes.filter((outcome) => outcome === 'SENDER_FULL').length, 50 - NOTIFICATION_QUEUE_LIMITS.perSender)
	assert.equal(await a.enqueue(entry(randomUUID())), 'OK', 'another sender still has room')
})

test('an oversized entry is refused before it reaches Redis', async () => {
	const { prefix, a } = queues()
	const large = { ...entry(randomUUID()), toUserId: 'x'.repeat(900 * 1024) }
	assert.equal(await a.enqueue(large), 'ENTRY_TOO_LARGE')
	assert.equal(await replicaA.exists(prefix), 0)
})

test('the scheduler takes only due entries, a bounded batch at a time, and frees sender slots', async () => {
	const { prefix, a, b } = queues()
	const now = Date.now()
	// More due entries than two takes can return, so both concurrent takes are full.
	const due = 2 * NOTIFICATION_QUEUE_LIMITS.batch + 10
	const senders = Array.from({ length: due }, () => randomUUID())
	for (const sender of senders) assert.equal(await a.enqueue(entry(sender, now - 1000)), 'OK')
	const later = entry(senders[0], now + 60_000)
	assert.equal(await a.enqueue(later), 'OK')

	const [first, second] = await Promise.all([a.takeDue(now), b.takeDue(now)])
	assert.deepEqual([first.length, second.length], [NOTIFICATION_QUEUE_LIMITS.batch, NOTIFICATION_QUEUE_LIMITS.batch])
	assert.equal(new Set([...first, ...second].map((item) => item.id)).size, 2 * NOTIFICATION_QUEUE_LIMITS.batch, 'no entry taken twice')
	const rest = await a.takeDue(now)
	assert.equal(rest.length, 10)
	assert.deepEqual((await a.list()).map((item) => item.id), [later.id])
	// Senders whose only entry fired hold no count; the one with a pending entry holds one.
	assert.deepEqual(await replicaA.hgetall(`${prefix}:senders`), { [senders[0]]: '1' })
	assert.deepEqual(await replicaA.hkeys(`${prefix}:owners`), [later.id])
})

test('cancel removes the entry, frees its slot, and a second cancel finds nothing', async () => {
	const { prefix, a, b } = queues()
	const sender = randomUUID()
	const queued = Array.from({ length: NOTIFICATION_QUEUE_LIMITS.perSender }, () => entry(sender))
	for (const item of queued) assert.equal(await a.enqueue(item), 'OK')
	assert.equal(await a.enqueue(entry(sender)), 'SENDER_FULL')
	const [one, two] = await Promise.all([a.cancel(queued[0].id), b.cancel(queued[0].id)])
	assert.equal([one, two].filter(Boolean).length, 1, 'exactly one cancel wins')
	assert.equal((one ?? two).id, queued[0].id)
	assert.equal(await a.enqueue(entry(sender)), 'OK')
	assert.equal(await replicaA.hget(`${prefix}:senders`, sender), String(NOTIFICATION_QUEUE_LIMITS.perSender))
})

test('purge returns what it removed and leaves no queue state behind', async () => {
	const { prefix, a } = queues()
	const ids = []
	for (let i = 0; i < 3; i++) {
		const item = entry(randomUUID())
		ids.push(item.id)
		await a.enqueue(item)
	}
	await replicaA.hset(prefix, 'unindexed', '{}')
	assert.deepEqual((await a.purge()).map((item) => item.id).sort(), ids.sort())
	assert.equal(await replicaA.exists(prefix, `${prefix}:due`, `${prefix}:senders`, `${prefix}:owners`), 0)
})

test('queue keys expire after the last enqueue', async () => {
	const { prefix, a } = queues()
	await a.enqueue(entry(randomUUID()))
	for (const key of [prefix, `${prefix}:due`, `${prefix}:senders`, `${prefix}:owners`]) {
		const ttl = await replicaA.ttl(key)
		assert.ok(ttl > 0 && ttl <= NOTIFICATION_QUEUE_LIMITS.ttlSeconds, `${key} ttl ${ttl}`)
	}
})

test('a sender slot is released even when the stored entry is not valid JSON for Redis', async () => {
	const { prefix, a } = queues()
	const sender = randomUUID()
	// JSON.stringify writes a lone surrogate as an escape Redis's cjson rejects.
	const fired = { ...entry(sender, Date.now() - 1000), text: 'a'.repeat(10) + '\ud83d' }
	const cancelled = { ...entry(sender), text: '\ud83d' }
	assert.equal(await a.enqueue(fired), 'OK')
	assert.equal(await a.enqueue(cancelled), 'OK')
	assert.equal((await a.takeDue()).length, 1)
	assert.notEqual(await a.cancel(cancelled.id), null)
	assert.deepEqual([await replicaA.hlen(`${prefix}:senders`), await replicaA.hlen(`${prefix}:owners`)], [0, 0])
})

test('an entry deleted outside these scripts frees its sender slot when its id falls due', async () => {
	const { prefix, a } = queues()
	const sender = randomUUID()
	const gone = entry(sender, Date.now() - 1000)
	// Still indexed, so the take below does not find the index empty.
	const pending = entry(randomUUID(), Date.now() + 60_000)
	assert.equal(await a.enqueue(gone), 'OK')
	assert.equal(await a.enqueue(pending), 'OK')
	await replicaA.hdel(prefix, gone.id)
	assert.deepEqual(await a.takeDue(), [])
	assert.deepEqual(await replicaA.hgetall(`${prefix}:senders`), { [pending.fromUserId]: '1' })
	assert.deepEqual(await replicaA.hkeys(`${prefix}:owners`), [pending.id])
})

test('a hash written before the due index existed is dropped once nothing indexed is pending', async () => {
	const { prefix, a } = queues()
	await replicaA.hset(prefix, 'legacy-entry', JSON.stringify({ id: 'legacy-entry', fireAt: 0 }))
	const pending = entry(randomUUID(), Date.now() + 60_000)
	assert.equal(await a.enqueue(pending), 'OK')
	// An indexed entry is still pending: nothing is dropped yet.
	assert.deepEqual(await a.takeDue(), [])
	assert.equal(await replicaA.hexists(prefix, 'legacy-entry'), 1)
	assert.notEqual(await a.cancel(pending.id), null)
	assert.deepEqual(await a.takeDue(), [])
	assert.equal(await replicaA.exists(prefix, `${prefix}:due`, `${prefix}:senders`, `${prefix}:owners`), 0)
})

test('queue samples report indexed payload bytes, depth and the oldest overdue entry', async () => {
	const { prefix, a, b } = queues()
	const now = 100_000
	const first = { ...entry(randomUUID(), now + 30), text: 'a\u{1f642}' }
	const second = entry(randomUUID(), now + 3000)
	const bytes = (item) => Buffer.byteLength(JSON.stringify(item))
	const empty = { pending: 0, bytes: 0, oldestOverdueSeconds: 0 }
	assert.deepEqual(await a.stats(now), empty)
	assert.equal(await a.enqueue(first), 'OK')
	assert.equal(await b.enqueue(second), 'OK')
	await replicaA.hset(prefix, 'unindexed', 'old')
	assert.deepEqual(await b.stats(now), { pending: 2, bytes: bytes(first) + bytes(second), oldestOverdueSeconds: 0 })
	assert.deepEqual(await a.stats(now + 1280), { pending: 2, bytes: bytes(first) + bytes(second), oldestOverdueSeconds: 1.25 })
	assert.equal((await b.takeDue(now + 1280))[0].id, first.id)
	assert.deepEqual(await b.stats(now + 1280), { pending: 1, bytes: bytes(second), oldestOverdueSeconds: 0 })
	assert.equal((await a.cancel(second.id)).id, second.id)
	assert.deepEqual(await b.stats(now + 4000), empty)
})

test('taking and cancelling the same due entries returns each once', async () => {
	const { prefix, a, b } = queues()
	const entries = Array.from({ length: 10 }, () => entry(randomUUID(), 100))
	for (const item of entries) assert.equal(await a.enqueue(item), 'OK')
	const [first, taken, ...rest] = await Promise.all([
		b.cancel(entries[0].id), a.takeDue(100), ...entries.slice(1).map(item => b.cancel(item.id))
	])
	const returned = [first, ...taken, ...rest].filter(Boolean).map(item => item.id).sort()
	assert.deepEqual(returned, entries.map(item => item.id).sort())
	assert.equal(await replicaA.exists(prefix, `${prefix}:due`, `${prefix}:senders`, `${prefix}:owners`), 0)
})

test('empty takes and purges clear stray queue bookkeeping', async () => {
	for (const action of ['takeDue', 'purge']) {
		const { prefix, a } = queues()
		await replicaA.hset(`${prefix}:senders`, 'old-sender', 1)
		await replicaA.hset(`${prefix}:owners`, 'old-id', 'old-sender')
		if (action === 'purge') {
			// More indexed ids than a single purge returns, as on a reduced cap.
			await replicaA.zadd(`${prefix}:due`, 10, 'first', 20, 'second')
			await createNotificationQueue(replicaA, prefix, { ...NOTIFICATION_QUEUE_LIMITS, entries: 1 }).purge()
		} else await a.takeDue()
		assert.equal(await replicaA.exists(`${prefix}:due`, `${prefix}:senders`, `${prefix}:owners`), 0)
	}
})

test('an expired queue releases its sender slots without a scheduler tick', async () => {
	const { prefix } = queues()
	const queue = createNotificationQueue(replicaA, prefix, { ...NOTIFICATION_QUEUE_LIMITS, perSender: 1, ttlSeconds: 1 })
	const sender = randomUUID()
	assert.equal(await queue.enqueue(entry(sender)), 'OK')
	assert.equal(await queue.enqueue(entry(sender)), 'SENDER_FULL')
	const end = Date.now() + 5000
	while (await replicaA.exists(prefix, `${prefix}:due`, `${prefix}:senders`, `${prefix}:owners`)) {
		assert.ok(Date.now() < end, 'all queue keys expire')
		await new Promise(resolve => setTimeout(resolve, 50))
	}
	assert.equal(await queue.enqueue(entry(sender)), 'OK')
})

test('a take whose Redis reply is lost consumes the batch once', async () => {
	const { prefix, a } = queues()
	for (let i = 0; i < 3; i++) assert.equal(await a.enqueue(entry(randomUUID(), 100)), 'OK')
	// Lose the reply after Redis has executed the command. A timeout alone
	// cannot tell the caller which side of that boundary it happened on.
	const lostReply = { eval: async (...args) => {
		const reply = await replicaB.eval(...args)
		assert.equal(reply.length, 3)
		throw new Error('reply lost')
	} }
	await assert.rejects(createNotificationQueue(lostReply, prefix).takeDue(100), /reply lost/)
	assert.deepEqual(await a.takeDue(100), [])
	assert.equal(await replicaA.zcard(`${prefix}:due`), 0)
})
