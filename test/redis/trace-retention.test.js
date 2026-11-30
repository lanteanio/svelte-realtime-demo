import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createTraceLog, TRACE_LIMITS } from '../../src/lib/server/forget-traces.js'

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
	await delay(Math.max(0, expires - Date.now()) + 25)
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
	for (const family of ['totals', 'sizes', 'starts', 'expires']) {
		await a.del(prefix + 'trace-index:' + family)
		assert.equal(await second.stats(), null)
		assert.equal((await second.append('other', null, ['other'])).status, -1)
		await second.prepare()
		assert.equal((await first.stats()).bytes, 6)
	}
	assert.equal((await first.append('other', null, ['other'])).status, 0)
	assert.equal(await first.erase('owner'), 1)
	assert.equal((await second.append('other', null, ['other'])).status, 1)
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
