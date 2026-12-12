import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { redisTime } from '../helpers/redis-clock.js'
import { sourceDigest } from '../../src/lib/server/rpc-budget-key.js'
import { CREATE_SESSION, REFRESH_SESSION, REVOKE_SESSION, UPDATE_SESSION_FIELD } from '../../src/lib/server/session-admission.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
const redis = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const other = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const prefix = `session-test:${randomUUID()}:`
const keys = new Set()
after(async () => {
	if (keys.size) await redis.del(...keys)
	await Promise.all([redis.quit(), other.quit()])
})

function groupPrefixes(group) {
	const stem = `${prefix}${group}:`
	return {
		stem,
		slots: `${stem}slots`,
		issuance: `${stem}issuance`,
		sources: `${stem}sources`,
		results: `${stem}results`,
		unconfirmed: `${stem}unconfirmed`,
		srcSlotsPrefix: `${stem}src-slots:`,
		srcUnconfirmedPrefix: `${stem}src-unconfirmed:`
	}
}

function admit(group, id, capacity, rate = 1000, probationTtl = 60, source = 'peer', sourceRate = 1000, client = redis, {
	unconfirmedCap = capacity,
	sourceUnconfirmedCap = capacity,
	sourceCap = capacity
} = {}) {
	const g = groupPrefixes(group)
	const names = [
		`${g.stem}session:${id}`, g.slots, g.issuance, g.sources, g.results,
		g.unconfirmed, `${g.srcSlotsPrefix}${source}`, `${g.srcUnconfirmedPrefix}${source}`
	]
	names.forEach(key => keys.add(key))
	return client.eval(
		CREATE_SESSION, 8, ...names,
		capacity, rate, probationTtl, id, randomUUID(), 'Visitor', '#112233', 'acme',
		source, sourceRate, unconfirmedCap, sourceUnconfirmedCap, sourceCap
	)
}

function refresh(group, id, capacity, client = redis, sourceCapacity = capacity) {
	const g = groupPrefixes(group)
	const session = `${g.stem}session:${id}`
	return client.eval(REFRESH_SESSION, 3, session, g.slots, g.unconfirmed, id, capacity, g.srcSlotsPrefix, g.srcUnconfirmedPrefix, sourceCapacity)
}

function update(group, id, value, capacity, client = redis, sourceCapacity = capacity) {
	const g = groupPrefixes(group)
	return client.eval(
		UPDATE_SESSION_FIELD, 3, `${g.stem}session:${id}`, g.slots, g.unconfirmed,
		'tenant', value, id, capacity, g.srcSlotsPrefix, g.srcUnconfirmedPrefix, sourceCapacity
	)
}

test('concurrent cookie-discarding requests cannot exceed session capacity', async () => {
	const outcomes = await Promise.all(Array.from({ length: 1000 }, (_, id) => admit('capacity', String(id), 10)))
	assert.equal(outcomes.filter(value => value === 1).length, 10)
	assert.equal(await redis.zcard(`${prefix}capacity:slots`), 10)
	assert.equal((await redis.keys(`${prefix}capacity:session:*`)).length, 10)
})

test('issuance is bounded independently of retained capacity', async () => {
	const outcomes = await Promise.all(Array.from({ length: 100 }, (_, id) => admit('rate', String(id), 1000, 3)))
	assert.equal(outcomes.filter(value => value === 1).length, 3)
	assert.equal(await redis.zcard(`${prefix}rate:slots`), 3)
})

test('refresh holds a capacity reservation and missing sessions cannot resurrect it', async () => {
	assert.equal(await admit('refresh', 'one', 1), 1)
	const g = groupPrefixes('refresh')
	const session = `${g.stem}session:one`
	await redis.zadd(g.slots, 1, 'one')
	const values = await refresh('refresh', 'one', 1)
	assert.equal(Object.fromEntries(Array.from({ length: values.length / 2 }, (_, i) => [values[i * 2], values[i * 2 + 1]])).name, 'Visitor')
	assert.ok(Number(await redis.zscore(g.slots, 'one')) > Date.now())
	assert.equal(await admit('refresh', 'two', 1), 0)
	await redis.del(session)
	assert.deepEqual(await refresh('refresh', 'one', 1), [])
	assert.equal(await update('refresh', 'one', 'acme', 1), 0)
	assert.equal(await redis.exists(session), 0)
	await redis.zadd(g.slots, 1, 'one')
	await redis.zadd(`${g.srcSlotsPrefix}peer`, 1, 'one')
	assert.equal(await admit('refresh', 'two', 1), 1)
})

test('old sessions require capacity before their lifetime can be extended', async () => {
	assert.equal(await admit('legacy', 'current', 1), 1)
	const g = groupPrefixes('legacy')
	const old = `${g.stem}session:old`
	keys.add(old)
	await redis.hset(old, { id: randomUUID(), name: 'Visitor', color: '#112233', org: 'acme' })
	await redis.expire(old, 30)
	const values = await refresh('legacy', 'old', 1)
	assert.equal(values[values.indexOf('name') + 1], 'Visitor')
	assert.equal(await redis.zscore(g.slots, 'old'), null)
	assert.ok(await redis.ttl(old) <= 30)
	assert.equal(await redis.zcard(g.slots), 1)
})

test('replicas share source admission while existing sessions remain usable behind the same NAT', async () => {
	const group = 'shared'
	const g = groupPrefixes(group)
	const secret = g.stem + 'secret'
	keys.add(secret)
	const [one, same] = await Promise.all([sourceDigest(redis, secret, '192.0.2.5'), sourceDigest(other, secret, '::ffff:192.0.2.5')])
	const two = await sourceDigest(other, secret, '192.0.2.6')
	assert.equal(one, same)
	const issue = (client, id, digest, cap = 4) => admit(group, id, cap, 3, 60, digest, 1, client)
	assert.equal(await issue(redis, 'one', one), 1)
	assert.equal(await issue(other, 'two', same), -2)
	assert.equal(await issue(other, 'three', two), 1)
	assert.equal(await issue(redis, 'four', 'third-source'), 1)
	assert.equal(await issue(other, 'five', 'fourth-source'), -1)
	assert.equal(await issue(other, 'six', 'fifth-source', 3), 0)
	assert.deepEqual(await redis.hgetall(g.results), { created: '3', source: '1', minute: '1', capacity: '1' })
	assert.equal(await redis.hlen(g.sources), 4)
	assert.ok(await other.ttl(g.sources) > 0)
	assert.ok((await refresh(group, 'one', 3, other)).length > 0)
	await other.del(secret)
	const changed = await sourceDigest(other, secret, '192.0.2.5')
	assert.notEqual(changed, one)
	assert.equal(await sourceDigest(redis, secret, '192.0.2.5'), changed)
})

test('probation slots expire quickly, confirmation earns an hour, and one source cannot starve another', async () => {
	const group = 'probation'
	const g = groupPrefixes(group)
	const opts = { unconfirmedCap: 3, sourceUnconfirmedCap: 2, sourceCap: 3 }

	// Source A fills its unconfirmed share (2); a third unconfirmed create is refused source_capacity (-4).
	assert.equal(await admit(group, 'a-1', 6, 100, 1, 'src-a', 100, redis, opts), 1)
	assert.equal(await admit(group, 'a-2', 6, 100, 1, 'src-a', 100, other, opts), 1)
	assert.equal(await admit(group, 'a-3', 6, 100, 1, 'src-a', 100, redis, opts), -4)

	// Source B is still admitted while source A is at its per-source cap.
	assert.equal(await admit(group, 'b-1', 6, 100, 1, 'src-b', 100, other, opts), 1)

	// Fleet unconfirmed pool is now 3/3; a third source is blocked from unconfirmed pool (-3) without filling confirmed slots.
	assert.equal(await admit(group, 'c-1', 6, 100, 1, 'src-c', 100, redis, opts), -3)
	assert.equal(await redis.exists(`${g.srcSlotsPrefix}src-c`), 0, 'refused source allocates no slot set')

	// A returning cookie earns an hour and immediately releases its unconfirmed slot.
	assert.ok((await refresh(group, 'a-1', 6, other, opts.sourceCap)).length > 0)
	assert.equal(await redis.zscore(g.unconfirmed, 'a-1'), null)
	assert.equal(await redis.zscore(`${g.srcUnconfirmedPrefix}src-a`, 'a-1'), null)
	assert.ok(await redis.ttl(`${g.stem}session:a-1`) > 3590)
	assert.ok(await redis.ttl(`${g.srcSlotsPrefix}src-a`) > 3590)

	// Confirming a-2 as well leaves src-a with 2 confirmed + 0 unconfirmed (below unconfirmed caps).
	assert.ok((await refresh(group, 'a-2', 6, redis, opts.sourceCap)).length > 0)
	// Admitting a-4 brings src-a to 3 total retained (2 confirmed + 1 unconfirmed < sourceUnconfirmedCap 2, unconfirmed 2 < 3).
	const before = await redisTime(redis)
	assert.equal(await admit(group, 'a-4', 6, 100, 1, 'src-a', 100, redis, opts), 1)
	const after = await redisTime(redis)
	const deadline = Number(await redis.zscore(g.slots, 'a-4'))
	assert.ok(deadline >= Math.min(before, after) + 1000 && deadline <= Math.max(before, after) + 1000)
	assert.equal(await redis.pexpiretime(`${g.stem}session:a-4`), deadline)
	// a-5 hits the total per-source cap (3/3) specifically, even with fleet and source unconfirmed pools below cap.
	assert.equal(await admit(group, 'a-5', 6, 100, 1, 'src-a', 100, other, opts), -4)

	// The host and Docker clocks can diverge. Assert the one-second
	// expiry above and wait for Redis itself to reach that instant.
	const expiry = Math.max(deadline, Number(await redis.zscore(g.slots, 'b-1')))
	const stop = performance.now() + 10000
	while (await redisTime(redis) <= expiry) {
		assert.ok(performance.now() < stop, 'Redis did not reach the probation deadline')
		await delay(25)
	}
	assert.equal(await redis.exists(`${g.stem}session:a-1`), 1)
	assert.equal(await redis.exists(`${g.stem}session:a-4`), 0)
	assert.equal(await redis.exists(`${g.stem}session:b-1`), 0)
	assert.notEqual(await redis.zscore(g.slots, 'a-1'), null)
	assert.notEqual(await redis.zscore(`${g.srcSlotsPrefix}src-a`, 'a-1'), null)
	assert.ok(await redis.ttl(g.slots) > 10, 'probation creates must not shorten fleet slots TTL')
	assert.ok(await redis.ttl(`${g.srcSlotsPrefix}src-a`) > 10, 'probation creates must not shorten per-source slots TTL')

	// Refreshing a-1 prunes expired sibling a-4 from src-slots:src-a even without a new CREATE_SESSION.
	assert.ok((await refresh(group, 'a-1', 6, redis, opts.sourceCap)).length > 0)
	assert.equal(await redis.zscore(`${g.srcSlotsPrefix}src-a`, 'a-4'), null)

	// Both source C and source A can take freed slots again; confirmed a-1 and a-2 still count toward src-a's cap.
	assert.equal(await admit(group, 'c-after', 6, 100, 60, 'src-c', 100, redis, opts), 1)
	assert.equal(await admit(group, 'a-after', 6, 100, 60, 'src-a', 100, other, opts), 1)
	assert.equal(await admit(group, 'a-over', 6, 100, 60, 'src-a', 100, redis, opts), -4)

	// Updating a field on an unconfirmed session also confirms it and clears its unconfirmed slot.
	assert.equal(await update(group, 'a-after', 'acme', 6, redis, opts.sourceCap), 1)
	assert.equal(await redis.zscore(g.unconfirmed, 'a-after'), null)
	assert.equal(await redis.zscore(`${g.srcUnconfirmedPrefix}src-a`, 'a-after'), null)

	// Revoking a-after releases its slot from both fleet and per-source sets.
	const aAfterId = await redis.hget(`${g.stem}session:a-after`, 'id')
	assert.equal(await redis.eval(
		REVOKE_SESSION, 3, `${g.stem}session:a-after`, g.slots, g.unconfirmed,
		aAfterId, 'a-after', g.srcSlotsPrefix, g.srcUnconfirmedPrefix
	), 1)
	assert.equal(await redis.zscore(`${g.srcSlotsPrefix}src-a`, 'a-after'), null)
})

test('reads and field writes advance one stage at a time using the same stable Redis clock', async () => {
	const group = 'gradual'
	assert.equal(await admit(group, 'day', 10, 100, 300, 'src-a'), 1)
	const g = groupPrefixes(group)
	const session = `${g.stem}session:day`
	const source = `${g.srcSlotsPrefix}src-a`
	const minute = 60 * 1000
	const hour = 60 * minute
	const day = 24 * hour

	async function stageExpiry(stage, lifetime) {
		assert.equal(await redis.hget(session, 'expiry_stage'), stage)
		const expires = Number(await redis.call('PEXPIRETIME', session))
		const remaining = expires - await redisTime(redis)
		assert.ok(remaining > lifetime - 1000 && remaining <= lifetime, `stage ${stage} remaining: ${remaining}`)
		assert.equal(Number(await redis.zscore(g.slots, 'day')), expires)
		assert.equal(Number(await redis.zscore(source, 'day')), expires)
		assert.equal(Number(await redis.call('PEXPIRETIME', g.slots)), expires)
		assert.equal(Number(await redis.call('PEXPIRETIME', source)), expires)
	}

	await stageExpiry('0', 5 * minute)
	assert.equal(await update(group, 'day', 'acme', 10, other), 1)
	await stageExpiry('1', hour)
	assert.equal(await redis.zscore(g.unconfirmed, 'day'), null)
	assert.equal(await redis.zscore(`${g.srcUnconfirmedPrefix}src-a`, 'day'), null)
	const confirmedAt = await redis.hget(session, 'expiry_since')

	await Promise.all([
		refresh(group, 'day', 10),
		update(group, 'day', 'globex', 10, other),
		refresh(group, 'day', 10, other)
	])
	await stageExpiry('1', hour)
	assert.equal(await redis.hget(session, 'expiry_since'), confirmedAt)
	assert.equal(await redis.hget(session, 'tenant'), 'globex')

	const early = await redisTime(redis) - 30 * minute + 5000
	await redis.hset(session, 'expiry_since', early)
	await refresh(group, 'day', 10)
	await stageExpiry('1', hour)
	assert.equal(await redis.hget(session, 'expiry_since'), String(early))
	await redis.hset(session, 'expiry_since', await redisTime(redis) - 30 * minute)
	await refresh(group, 'day', 10, other)
	await stageExpiry('2', day)
	const promotedAt = await redis.hget(session, 'expiry_since')
	assert.ok(Number(promotedAt) > early)
	assert.equal(await update(group, 'day', 'acme', 10), 1)
	await stageExpiry('2', day)
	assert.equal(await redis.hget(session, 'expiry_since'), promotedAt)

	await redis.hset(session, 'expiry_since', await redisTime(redis) - 12 * hour + 5000)
	assert.equal(await update(group, 'day', 'globex', 10, other), 1)
	await stageExpiry('2', day)
	await redis.hset(session, 'expiry_since', await redisTime(redis) - 12 * hour)
	assert.equal(await update(group, 'day', 'acme', 10, other), 1)
	await stageExpiry('3', 30 * day)
})

test('sessions created by older workers retain their maturity, while an older probation still earns only an hour', async () => {
	const group = 'older-worker'
	const g = groupPrefixes(group)
	assert.equal(await admit(group, 'probation', 10, 100, 300, 'peer'), 1)
	assert.equal(await admit(group, 'confirmed', 10, 100, 300, 'peer'), 1)
	const probation = `${g.stem}session:probation`
	const confirmed = `${g.stem}session:confirmed`
	await redis.hdel(probation, 'expiry_stage')
	await redis.hdel(confirmed, 'expiry_stage')
	await redis.zrem(g.unconfirmed, 'confirmed')
	await redis.zrem(`${g.srcUnconfirmedPrefix}peer`, 'confirmed')
	await redis.expire(confirmed, 30 * 24 * 3600)

	await refresh(group, 'probation', 10)
	assert.equal(await redis.hget(probation, 'expiry_stage'), '1')
	assert.ok(await redis.ttl(probation) <= 3600)
	await refresh(group, 'confirmed', 10)
	assert.equal(await redis.hget(confirmed, 'expiry_stage'), '3')
	assert.ok(await redis.ttl(confirmed) > 2_591_900)
})

test('a legacy session can be read but cannot extend a full source reservation', async () => {
	const group = 'legacy-source'
	const g = groupPrefixes(group)
	const source = `${g.srcSlotsPrefix}peer`
	assert.equal(await admit(group, 'current', 10, 100, 1, 'peer'), 1)
	const old = `${g.stem}session:old`
	keys.add(old)
	await redis.hset(old, { id: randomUUID(), name: 'Visitor', color: '#112233', org: 'acme', src: 'peer' })
	await redis.expire(old, 60)

	assert.ok((await refresh(group, 'old', 10, redis, 1)).includes('Visitor'))
	assert.equal(await redis.hget(old, 'expiry_stage'), null)
	assert.equal(await redis.zscore(source, 'old'), null)
	assert.equal(await update(group, 'old', 'globex', 10, other, 1), 0)
	assert.ok(await redis.ttl(old) <= 60)

	await delay(1150)
	assert.equal(await update(group, 'old', 'globex', 10, other, 1), 1)
	assert.equal(await redis.hget(old, 'expiry_stage'), '3')
	assert.equal(await redis.hget(old, 'tenant'), 'globex')
	assert.equal(await redis.zcard(source), 1)
})
