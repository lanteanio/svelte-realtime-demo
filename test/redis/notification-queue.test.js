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
