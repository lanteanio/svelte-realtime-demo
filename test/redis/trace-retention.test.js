import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createTraceLog, TRACE_LIMITS, TRACE_SOURCE_FULL } from '../../src/lib/server/forget-traces.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
const a = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const b = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const prefixes = []
after(async () => {
	for (const prefix of prefixes) {
		const keys = await a.keys(prefix + '*')
		if (keys.length) await a.unlink(...keys)
	}
	await Promise.all([a.quit(), b.quit()])
})

function open(options = {}) {
	const prefix = 'traces-test:' + randomUUID() + ':'
	prefixes.push(prefix)
	const limits = { ...TRACE_LIMITS, ...options }
	return {
		prefix, first: createTraceLog(a, prefix, limits), second: createTraceLog(b, prefix, limits),
		key: owner => prefix + 'log:' + owner
	}
}

test('two replicas reserve complete bursts within row, visitor and shared byte caps', async () => {
	const { first, second, key } = open({ rows: 4, bytes: 32, users: 3, fleetBytes: 16 })
	await Promise.all([first.prepare(), second.prepare()])
	const entries = ['xx', 'yy'] // 8 UTF-8 bytes after JSON encoding
	const repeated = await Promise.all([first.append('a', null, entries), second.append('a', null, entries), first.append('a', null, entries)])
	assert.deepEqual(repeated.map(r => r.status).sort(), [0, 1, 1])
	assert.equal(await a.llen(key('a')), 4)
	assert.equal((await second.append('b', null, ['b'])).status, 0)
	assert.deepEqual(await a.lrange(key('a'), 0, -1), [...entries, ...entries].map(x => JSON.stringify(x)))
	assert.equal(await second.erase('a'), 4)
	const arrivals = await Promise.all(['a','b','c','d'].map((id, i) => (i % 2 ? first : second).append(id, null, ['x'])))
	assert.deepEqual(arrivals.map(r => r.status).sort(), [0, 1, 1, 1])
	const { users, rows, bytes } = await first.stats()
	assert.deepEqual({ users, rows, bytes }, { users: 3, rows: 3, bytes: 9 })
})

test('absolute expiration is identical on repeated writes and refusals, then capacity is reusable', async () => {
	const { first, second, key } = open({ rows: 4, bytes: 8, users: 1, fleetBytes: 20, lifetimeMs: 1500 })
	await first.prepare()
	assert.equal((await first.append('a', null, ['\u00e9'])).status, 1)
	const expires = await a.pexpiretime(key('a'))
	await delay(25)
	assert.equal((await second.append('a', null, ['\u00e9'])).status, 1)
	assert.equal((await first.append('a', null, ['x'])).status, 0)
	assert.equal(await a.pexpiretime(key('a')), expires)
	const stats = await second.stats()
	assert.equal(stats.bytes, 8)
	assert.ok(stats.oldestSeconds > 0)
	// Redis decides when a log expires. The test runner's wall clock can
	// differ from the Redis host's clock, even for a loopback container.
	const deadline = performance.now() + 5000
	for (let ttl = await a.pttl(key('a')); ttl !== -2; ttl = await a.pttl(key('a'))) {
		assert.ok(ttl >= 0, 'the log retains its expiry')
		const remaining = deadline - performance.now()
		assert.ok(remaining > 0, 'Redis expired the first log within five seconds')
		await delay(Math.min(ttl + 1, remaining))
	}
	assert.equal((await second.append('b', null, ['x'])).status, 1)
	assert.equal(await a.exists(key('a')), 0)
	assert.equal((await first.stats()).rows, 1)
})

test('adoption enforces limits on existing logs before admitting a new writer', async () => {
	const { first, second, key } = open({ rows: 3, bytes: 320, users: 2, fleetBytes: 640, lifetimeMs: 60000 })
	const born = Date.now() - 15000
	const legacy = Array.from({ length: 5 }, (_, i) => JSON.stringify({ ts: born + i, action: 'trace ' + i }))
	await a.rpush(key('old'), ...legacy)
	await a.pexpire(key('old'), 60000)
	await a.rpush(key('expired'), JSON.stringify({ ts: born - 60000 }))
	assert.equal((await second.append('new', null, ['x'])).status, -1)
	await first.prepare()
	assert.deepEqual(await a.lrange(key('old'), 0, -1), legacy.slice(-3))
	assert.equal(await a.pexpiretime(key('old')), born + 60000)
	assert.equal(await a.exists(key('expired')), 0)
	assert.equal((await first.stats()).bytes, legacy.slice(-3).reduce((sum, raw) => sum + Buffer.byteLength(raw), 0))
	assert.equal((await second.append('new', null, ['x'])).status, 1)
	assert.equal(await first.erase('old'), 3)
	assert.equal((await second.stats()).users, 1)
})

test('an accepted session append racing revocation and erasure cannot recreate the log', async () => {
	const { first, second, prefix, key } = open()
	const session = prefix + 'session'
	await first.prepare()
	await b.hset(session, 'id', 'owner')
	assert.equal((await first.append('owner', session, ['before'])).status, 1)
	const append = first.append('owner', session, ['racing'])
	await b.del(session)
	await second.erase('owner')
	assert.ok([1, -2].includes((await append).status))
	assert.equal((await first.append('owner', session, ['late'])).status, -2)
	assert.equal(await a.exists(key('owner')), 0)
	assert.equal((await second.stats()).bytes, 0)
})

test('an incomplete accounting index is rebuilt before the next write or scrape', async () => {
	const { first, second, prefix } = open({ rows: 4, bytes: 32, users: 1, fleetBytes: 32 })
	await first.prepare()
	await first.append('owner', null, ['kept'])
	for (const family of ['sources', 'totals', 'sizes', 'starts', 'expires']) {
		await a.del(prefix + 'trace-index:' + family)
		assert.equal(await second.stats(), null)
		assert.equal((await second.append('other', null, ['other'])).status, -1)
		await second.prepare()
		assert.equal((await first.stats()).bytes, 6)
	}
	assert.equal((await first.append('other', null, ['other'])).status, 0)
	assert.equal(await first.erase('owner'), 1)
	assert.equal((await second.append('other', null, ['other'])).status, 1)
	// Evicting owners while sourced entries exist also forces a rebuild.
	await a.del(prefix + 'trace-index:owners')
	assert.equal(await first.stats(), null)
	assert.equal((await first.append('third', null, ['third'])).status, -1)
	await first.prepare()
	assert.equal((await second.stats()).bytes, 7)
})

test('post-drain reconciliation accounts for late legacy writes and replaced same-length logs', async () => {
	const { first, second, key } = open({ rows: 4, bytes: 160, users: 2, fleetBytes: 240, lifetimeMs: 60000 })
	const old = { id: 'old', ts: Date.now() - 15000 }
	await a.rpush(key('a'), JSON.stringify(old))
	await first.prepare()
	assert.equal((await second.stats()).complete, false)
	const replaced = { id: 'new after old removal', ts: Date.now() - 2500 }
	await b.del(key('a'))
	await b.rpush(key('a'), JSON.stringify(replaced))
	const late = JSON.stringify({ id: 'late', ts: Date.now() - 3000 })
	await b.rpush(key('b'), late)
	await second.reconcileAfterDrain()
	const totals = await first.stats()
	assert.equal(totals.complete, true)
	assert.equal(totals.rows, 2)
	assert.equal(totals.bytes, Buffer.byteLength(JSON.stringify(replaced)) + Buffer.byteLength(late))
	assert.equal(await a.pexpiretime(key('a')), replaced.ts + 60000)
	assert.equal((await first.append('c', null, ['new'])).status, 0)
	await first.beginRollout()
	assert.equal((await second.stats()).complete, false)
	await first.reconcileAfterDrain()
	assert.equal((await second.stats()).complete, true)
	assert.equal(await a.pexpiretime(key('a')), replaced.ts + 60000)
})

test('one source at its visitor-slot share cannot starve a second source, and erasure or expiry frees its slot', async () => {
	const { first, second, prefix } = open({ rows: 4, bytes: 64, users: 8, perSourceUsers: 3, fleetBytes: 512, lifetimeMs: 1200 })
	await Promise.all([first.prepare(), second.prepare()])

	// One source minting many fresh identities can hold at most perSourceUsers slots across replicas.
	const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? first : second).append(`src-a-${i}`, null, ['x'], 'source-a')))
	const admittedA = burst.filter(r => r.status === 1)
	assert.equal(admittedA.length, 3)
	assert.equal(burst.filter(r => r.status === TRACE_SOURCE_FULL).length, 5)

	// A second source can still append its first trace row even though source A is at its limit.
	assert.equal((await second.append('src-b-0', null, ['y'], 'source-b')).status, 1)

	// An already-admitted visitor from source A can keep appending to its own existing log.
	const activeA = burst.map((r, i) => r.status === 1 ? `src-a-${i}` : null).filter(Boolean)
	assert.equal((await first.append(activeA[0], null, ['more'], 'source-a')).status, 1)

	// Erasing one of source A's logs immediately frees one slot for source A.
	assert.equal(await second.erase(activeA[0]), 2)
	assert.equal((await first.append('src-a-replacement', null, ['z'], 'source-a')).status, 1)
	assert.equal((await second.append('src-a-overflow', null, ['z'], 'source-a')).status, TRACE_SOURCE_FULL)

	// While still capped at 3/3, expiry frees source A's slots on its next write.
	await delay(1300)
	assert.equal((await second.append('src-a-after-expiry', null, ['fresh'], 'source-a')).status, 1)

	// Selective eviction of the source index forces a clean rebuild rather than silently bypassing caps.
	await a.del(prefix + 'trace-index:sources')
	assert.equal((await first.append('src-c-0', null, ['c'], 'source-c')).status, -1)
	await first.prepare()
	assert.equal((await first.stats()).users, 1)
})

test('sizes stays 3-part for rolling compatibility and reconcileAfterDrain heals old-worker erasures', async () => {
	const { first, second, prefix, key } = open({ rows: 4, bytes: 64, users: 8, perSourceUsers: 2, fleetBytes: 512, lifetimeMs: 60000 })
	// Seed an existing pre-upgrade ledger (no totals.sourced, no owners/sources hashes) and verify in-place adoption.
	await first.prepare()
	await a.hdel(prefix + 'trace-index:totals', 'sourced')
	assert.equal((await first.append('a-1', null, ['one'], 'source-a')).status, 1)
	assert.equal((await second.append('a-2', null, ['two'], 'source-a')).status, 1)
	assert.equal((await first.append('b-1', null, ['three'], 'source-b')).status, 1)
	assert.equal((await first.append('a-3', null, ['blocked'], 'source-a')).status, TRACE_SOURCE_FULL)

	// Every entry in sizes remains strictly 3-part (rows:bytes:sha1) so earlier workers never fail parsing.
	const allSizes = await a.hgetall(prefix + 'trace-index:sizes')
	assert.equal(Object.keys(allSizes).length, 3)
	for (const value of Object.values(allSizes)) {
		assert.match(value, /^\d+:\d+:[0-9a-f]{40}$/)
	}

	// Simulate an older worker erasing a-1 (updating sizes/expires/starts/totals without touching owners/sources).
	const a1Key = key('a-1')
	const [rowsStr, bytesStr] = allSizes[a1Key].split(':')
	await a.unlink(a1Key)
	await a.hdel(prefix + 'trace-index:sizes', a1Key)
	await a.zrem(prefix + 'trace-index:expires', a1Key)
	await a.zrem(prefix + 'trace-index:starts', a1Key)
	await a.hincrby(prefix + 'trace-index:totals', 'rows', -Number(rowsStr))
	await a.hincrby(prefix + 'trace-index:totals', 'bytes', -Number(bytesStr))

	// Post-drain reconciliation reclaims the orphaned owner entry and restores source-a's freed slot.
	await second.reconcileAfterDrain()
	const stats = await first.stats()
	assert.equal(stats.complete, true)
	assert.equal(stats.users, 2)
	assert.equal(await a.hget(prefix + 'trace-index:sources', 's:source-a'), '1')
	assert.equal(await a.hlen(prefix + 'trace-index:owners'), 2)
	assert.equal((await first.append('a-3', null, ['unblocked'], 'source-a')).status, 1)
	assert.equal((await second.append('a-4', null, ['capped'], 'source-a')).status, TRACE_SOURCE_FULL)
})

test('expired logs from other sources ahead of a capped source are drained before refusing', async () => {
	const { first, second } = open({ rows: 4, bytes: 64, users: 40, perSourceUsers: 2, fleetBytes: 4096, lifetimeMs: 700 })
	await first.prepare()
	// 20 logs from other sources expire slightly before source-a's 2 logs (> 16 expireSome batch size).
	for (let i = 0; i < 20; i++) {
		assert.equal((await first.append(`other-${i}`, null, ['o'], `other-src-${i}`)).status, 1)
	}
	await delay(50)
	assert.equal((await first.append('a-1', null, ['a'], 'source-a')).status, 1)
	assert.equal((await second.append('a-2', null, ['a'], 'source-a')).status, 1)
	assert.equal((await first.append('a-3', null, ['a'], 'source-a')).status, TRACE_SOURCE_FULL)
	await delay(750)
	assert.equal((await second.append('a-after-batch-drain', null, ['a'], 'source-a')).status, 1)
})
