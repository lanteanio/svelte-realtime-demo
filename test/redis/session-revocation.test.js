import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { CREATE_SESSION, REVOKE_SESSION } from '../../src/lib/server/session-admission.js'
import { attachSession, createSessionRevocation, REVOCATION_CLOSE_CODE } from '../../src/lib/server/session-revocation.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
const client = createRedisClient({ url: process.env.REDIS_TEST_URL })
const redis = client.redis
const prefix = `revocation-test:${randomUUID()}:`
const keys = new Set()
const readers = []
after(async () => {
	await Promise.all(readers.map((revocation) => revocation.stop()))
	if (keys.size) await redis.del(...keys)
	await redis.quit()
})

async function admit(group, sessionId, userId) {
	const srcSlotsPrefix = `${prefix}${group}:src-slots:`
	const srcUnconfirmedPrefix = `${prefix}${group}:src-unconfirmed:`
	const names = [
		`${prefix}${group}:session:${sessionId}`, `${prefix}${group}:slots`, `${prefix}${group}:issuance`,
		prefix + 'sources', prefix + 'results', `${prefix}${group}:unconfirmed`,
		`${srcSlotsPrefix}test-peer`, `${srcUnconfirmedPrefix}test-peer`
	]
	names.forEach((key) => keys.add(key))
	assert.equal(await redis.eval(
		CREATE_SESSION, 8, ...names,
		100, 1000, 60, sessionId, userId, 'Visitor', '#112233', 'acme', 'test-peer', 100, 100, 100, 100
	), 1)
	return { session: names[0], slots: names[1], unconfirmed: names[5], srcSlotsPrefix, srcUnconfirmedPrefix }
}

const revoke = (keysOf, sessionId, userId) => redis.eval(
	REVOKE_SESSION, 3, keysOf.session, keysOf.slots, keysOf.unconfirmed,
	userId, sessionId, keysOf.srcSlotsPrefix, keysOf.srcUnconfirmedPrefix
)

test('revoking deletes the session and its capacity slot once, and only for its own identity', async () => {
	const userId = randomUUID()
	const stored = await admit('own', 'one', userId)
	assert.equal(await revoke(stored, 'one', randomUUID()), -1)
	assert.equal(await redis.exists(stored.session), 1, 'another identity leaves the session alone')
	assert.notEqual(await redis.zscore(stored.slots, 'one'), null)
	assert.notEqual(await redis.zscore(stored.unconfirmed, 'one'), null)
	assert.notEqual(await redis.zscore(`${stored.srcSlotsPrefix}test-peer`, 'one'), null)
	assert.notEqual(await redis.zscore(`${stored.srcUnconfirmedPrefix}test-peer`, 'one'), null)

	assert.equal(await revoke(stored, 'one', userId), 1)
	assert.equal(await redis.exists(stored.session), 0)
	assert.equal(await redis.zscore(stored.slots, 'one'), null)
	assert.equal(await redis.zscore(stored.unconfirmed, 'one'), null)
	assert.equal(await redis.zscore(`${stored.srcSlotsPrefix}test-peer`, 'one'), null)
	assert.equal(await redis.zscore(`${stored.srcUnconfirmedPrefix}test-peer`, 'one'), null)
	assert.equal(await revoke(stored, 'one', userId), 0, 'a repeat finds nothing')
})

test('concurrent revocations of one session delete it exactly once', async () => {
	const userId = randomUUID()
	const stored = await admit('race', 'one', userId)
	const outcomes = await Promise.all(Array.from({ length: 50 }, () => revoke(stored, 'one', userId)))
	assert.equal(outcomes.filter((value) => value === 1).length, 1)
	assert.equal(outcomes.filter((value) => value === 0).length, 49)
	assert.equal(await redis.zcard(stored.slots), 0)
})

function socket(revocation, id) {
	const userData = attachSession({ id, name: 'Visitor', color: '#112233', org: 'acme', tenant: null }, 'AAAAAAAAAAAAAAAAAAAAAA')
	return {
		closed: null,
		getUserData() { return userData },
		end(code, reason) { revocation.untrack(this); this.closed = { code, reason } }
	}
}

/** A replica: its own revocation state, with a reader connection the test can cut. */
function replica(streamKey) {
	const handle = { reader: null }
	const revocation = createSessionRevocation({
		redis: { redis, duplicate: () => (handle.reader = client.duplicate()) },
		streamKey,
		revokeSession: async () => 1
	})
	readers.push(revocation)
	handle.revocation = revocation
	handle.open = (id) => {
		const ws = socket(revocation, id)
		revocation.track(ws)
		return ws
	}
	return handle
}

test('a replica cut off from Redis during the revocation closes the socket once it is back', async () => {
	const streamKey = `${prefix}stream:cutoff`
	keys.add(streamKey)
	const a = replica(streamKey)
	const b = replica(streamKey)
	a.revocation.start()
	b.revocation.start()
	const alice = randomUUID()
	const caller = a.open(alice)
	const remoteTab = b.open(alice)
	await delay(300)

	// Wait for the socket to be gone, so no blocking read is still open on
	// the server when the revocation is written.
	const ended = b.reader.status === 'end' ? Promise.resolve() : once(b.reader, 'end')
	b.reader.disconnect()
	await ended
	await a.revocation.revoke(caller, { allow: ['forget'] })
	await delay(1_500)
	assert.equal(remoteTab.closed, null, 'B cannot have heard while it was cut off')

	await b.reader.connect()
	const deadline = Date.now() + 5_000
	while (!remoteTab.closed && Date.now() < deadline) await delay(50)
	assert.deepEqual(remoteTab.closed, { code: REVOCATION_CLOSE_CODE, reason: 'session_revoked' })

	// A reads its own entry and leaves its caller alone: a later revocation
	// from B, which A must read after the first, closes A's socket for Bob
	// while the caller is still open.
	const bob = randomUUID()
	const bobOnA = a.open(bob)
	await b.revocation.revoke(b.open(bob))
	while (!bobOnA.closed && Date.now() < deadline + 5_000) await delay(50)
	assert.equal(bobOnA.closed?.code, REVOCATION_CLOSE_CODE)
	assert.equal(caller.closed, null)
})

test('a replica that boots closes a socket whose identity was revoked just before it started', async () => {
	const streamKey = `${prefix}stream:boot`
	keys.add(streamKey)
	const a = replica(streamKey)
	const alice = randomUUID()
	await a.revocation.revoke(a.open(alice))

	const late = replica(streamKey)
	late.revocation.start()
	// A revocation written after boot: once it is read, so is the earlier one.
	const bob = randomUUID()
	const bobTab = late.open(bob)
	await a.revocation.revoke(a.open(bob))
	const deadline = Date.now() + 5_000
	while (!bobTab.closed && Date.now() < deadline) await delay(50)
	assert.equal(bobTab.closed?.code, REVOCATION_CLOSE_CODE)

	const lateTab = late.open(alice)
	assert.equal(lateTab.closed?.code, REVOCATION_CLOSE_CODE, 'an upgrade that raced the revocation is closed on open')
	const stranger = late.open(randomUUID())
	assert.equal(stranger.closed, null)
})
