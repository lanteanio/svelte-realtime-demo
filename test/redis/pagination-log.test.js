import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { PAGINATION_LOG_LIMITS, createPaginationLog, seedRows } from '../../src/lib/server/pagination-log.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
const a = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const b = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const keys = []
after(async () => {
	if (keys.length) await a.del(...keys)
	await Promise.all([a.quit(), b.quit()])
})

function open(limits = PAGINATION_LOG_LIMITS) {
	const prefix = `pagination-test:${randomUUID()}`
	const key = prefix + ':entries'
	const seq = prefix + ':seq'
	keys.push(key, seq, prefix + ':seeded', prefix + ':seed-state')
	return { prefix, key, seq, first: createPaginationLog(a, prefix, limits), second: createPaginationLog(b, prefix, limits) }
}
const fields = (i) => ({ ts: i, severity: 'info', message: 'message ' + i })
const legacy = (i) => JSON.stringify({ id: 'log-' + i, ts: i, severity: 'warn', message: 'legacy', seq: i })
const limits = { ...PAGINATION_LOG_LIMITS, seeded: 5, appended: 5, trimBatch: 2 }

test('sample severities are corrected at read time and visitor rows retain their choices', async () => {
	const { first, key } = open({ ...limits, seeded: 12 })
	const visitor = await first.append({ ts: 1, severity: 'error', message: 'GET /api/users/me 304 4ms' })
	const { data } = await first.page(0, 13)
	assert.equal(data[5].severity, 'info')
	assert.equal(data[11].severity, 'info')
	assert.equal(data[12].severity, 'error')
	assert.equal(data[12].id, visitor.entry.id)
	assert.equal(JSON.parse(await a.lindex(key, 11)).severity, 'error')
})

test('a page cursor stays on surviving rows across evictions and a purge', async () => {
	const { first, second } = open(limits)
	for (let i = 0; i < 5; i++) await first.append(fields(i))
	const start = await first.page(0, 7)
	assert.deepEqual(start.data.map(r => r.seq), [1, 2, 3, 4, 5, 6, 7])
	assert.deepEqual((await second.append(fields(6))).removed, ['log-6'])
	assert.deepEqual((await second.append(fields(7))).removed, ['log-7'])
	const middle = await first.page(start.cursor.offset, 2, start.cursor.after)
	assert.deepEqual(middle.data.map(r => r.seq), [8, 9])
	assert.deepEqual((await second.trimAppended()).removed, ['log-8', 'log-9'])
	const end = await first.page(middle.cursor.offset, 10, middle.cursor.after)
	assert.deepEqual(end.data.map(r => r.seq), [10, 11, 12])
	assert.equal(end.cursor, null)
})

test('interleaved writers publish unique increasing ids and evict the oldest exact rows', async () => {
	const { first, second, key } = open(limits)
	const added = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? first : second).append(fields(i))))
	assert.equal(new Set(added.map(r => r.entry.id)).size, 20)
	const retained = (await a.lrange(key, 0, -1)).map(raw => JSON.parse(raw).seq)
	assert.deepEqual(retained, [1, 2, 3, 4, 5, 21, 22, 23, 24, 25])
	assert.deepEqual(added.flatMap(r => r.removed).sort(), Array.from({ length: 15 }, (_, i) => 'log-' + (i + 6)).sort())
	const page = await first.page(0, 25)
	assert.deepEqual(page.data.map(r => r.seq), retained)
})

test('legacy overflow shrinks in bounded replies even when cron is disabled', async () => {
	const { first, key, seq } = open(limits)
	const seed = seedRows(1_000_000, limits.seeded)
	await a.rpush(key, ...seed, ...Array.from({ length: 10 }, (_, i) => legacy(i + 6)))
	await a.set(seq, 15)
	assert.deepEqual(await first.append(fields(1)), { entry: null, removed: ['log-6', 'log-7'], count: 2 })
	assert.deepEqual(await first.append(fields(2)), { entry: null, removed: ['log-8', 'log-9'], count: 2 })
	const accepted = await first.append(fields(3))
	assert.equal(accepted.entry.seq, 16)
	assert.deepEqual(accepted.removed, ['log-10', 'log-11'])
	const stats = await first.stats()
	assert.equal(stats.rows, 10)
	assert.equal(stats.backlog, 5)
	assert.ok(stats.bytes > 0)
	assert.deepEqual(await a.lrange(key, 0, 4), seed)
})

test('a visitor-only legacy list is purgeable and reseeding preserves the sequence', async () => {
	const { first, key, seq, prefix } = open(limits)
	await a.rpush(key, legacy(301), legacy(302))
	await a.set(seq, 302)
	assert.deepEqual(await first.trimAppended(), { removed: ['log-301', 'log-302'], count: 2 })
	const seed = await first.page(0, 10)
	assert.deepEqual(seed.data.map(r => r.seq), [1, 2, 3, 4, 5])
	assert.equal((await first.append(fields(1))).entry.seq, 303)
	const original = (await first.page(0, 10)).data
	const other = createPaginationLog(b, prefix, limits)
	assert.deepEqual((await other.page(0, 10)).data, original)
})

test('an oversized serialized append leaves the existing feed and sequence alone', async () => {
	const { first, key, seq } = open(limits)
	await first.page(0, 5)
	await assert.rejects(first.append({ message: 'x'.repeat(limits.entryBytes) }), RangeError)
	assert.equal(await a.llen(key), 5)
	assert.equal(await a.get(seq), '5')
})

test('a racing purge and append partition the visitor rows exactly once', async () => {
	const { first, second, key } = open(limits)
	for (let i = 0; i < 5; i++) await first.append(fields(i))
	const [trim, appends] = await Promise.all([first.trimAppended(),
		Promise.all(Array.from({ length: 5 }, (_, i) => second.append(fields(i))))])
	const kept = (await a.lrange(key, 5, -1)).map(raw => JSON.parse(raw).id)
	const observed = [...kept, ...trim.removed, ...appends.flatMap(r => r.removed)].sort()
	assert.deepEqual(observed, Array.from({ length: 10 }, (_, i) => 'log-' + (6 + i)).sort())
})

test('an unreadable legacy row still advances the page cursor', async () => {
	const { first, key, seq } = open(limits)
	await a.rpush(key, 'broken', legacy(302))
	await a.set(seq, 302)
	const empty = await first.page(0, 1)
	assert.deepEqual(empty.data, [])
	assert.equal(empty.hasMore, true)
	assert.equal(empty.cursor.offset, 1)
	assert.deepEqual((await first.page(empty.cursor.offset, 1, empty.cursor.after)).data.map(r => r.seq), [302])
})

test('a rolling legacy writer can shift the tail while a reader holds a cursor', async () => {
	const { first, key, seq, prefix } = open(limits)
	for (let i = 0; i < 5; i++) await first.append(fields(i))
	const { cursor } = await first.page(0, 7)
	assert.deepEqual(cursor, { offset: 7, after: 'log-7' })
	// Legacy writers only maintain the list and the sequence number.
	await b.lrem(key, 1, await b.lindex(key, 5))
	await b.rpush(key, legacy(await b.incr(seq)))
	await b.del(prefix + ':seed-state')
	const resumed = await first.page(cursor.offset, 4, cursor.after)
	assert.deepEqual(resumed.data.map(row => row.seq), [8, 9, 10, 11])
	assert.equal(resumed.cursor, null)
	const older = await first.page(cursor.offset, 2)
	assert.deepEqual(older.data.map(row => row.seq), [7, 8])
	assert.equal(older.cursor.after, 'log-8')
})

test('only the contiguous seed prefix survives adoption and the old boot guard stays pinned', async () => {
	const { first, key, prefix } = open(limits)
	const original = seedRows(100000, limits.seeded)
	original[2] = legacy(3)
	await b.rpush(key, ...original)
	const guard = prefix + ':seeded'
	await b.set(guard, '1', 'EX', 60)
	assert.equal((await first.stats()).backlog, 3)
	assert.equal(await b.ttl(guard), -1)
	assert.equal(await b.set(guard, '1', 'EX', 3600, 'NX'), null)
	assert.deepEqual((await first.trimAppended()).removed, ['log-3', 'log-4'])
	assert.deepEqual((await first.trimAppended()).removed, ['log-5'])
	assert.deepEqual(await a.lrange(key, 0, -1), original.slice(0, 2))
	await b.del(guard)
	await first.page(0, 2)
	assert.equal(await b.ttl(guard), -1)
})

test('losing the sequence counter preserves a retained visitor id ahead of the Redis clock', async () => {
	const { first, key, seq } = open(limits)
	await first.initialize()
	const future = 8_000_000_000_000
	await b.rpush(key, legacy(future), legacy(future - 1))
	await b.del(seq)
	const next = await first.append(fields(3))
	assert.equal(next.entry.seq, future + 1)
	assert.equal(next.entry.id, 'log-' + (future + 1))
	assert.deepEqual((await first.page(0, 10)).data.slice(-3).map(row => row.seq), [future, future - 1, future + 1])
})

test('one scheduled purge clears a full in-cap visitor log and preserves every seed row', async () => {
	const { first, key } = open(PAGINATION_LOG_LIMITS)
	await first.initialize()
	for (let i = 0; i < PAGINATION_LOG_LIMITS.appended; i++) {
		const res = await first.append(fields(i))
		assert.ok(res.entry, `append ${i} must succeed inside cap`)
	}
	assert.equal(await a.llen(key), PAGINATION_LOG_LIMITS.seeded + PAGINATION_LOG_LIMITS.appended)
	assert.equal((await first.stats()).backlog, PAGINATION_LOG_LIMITS.appended)

	const purged = await first.purgeAppended()
	assert.equal(purged.count, PAGINATION_LOG_LIMITS.appended)
	assert.deepEqual(
		purged.removed,
		Array.from({ length: PAGINATION_LOG_LIMITS.appended }, (_, i) => `log-${PAGINATION_LOG_LIMITS.seeded + i + 1}`)
	)
	assert.equal(await a.llen(key), PAGINATION_LOG_LIMITS.seeded)
	assert.equal((await first.stats()).backlog, 0)
	const tailPage = await first.page(175, 50)
	assert.deepEqual(tailPage.data.map(r => r.seq), Array.from({ length: 25 }, (_, i) => 176 + i))
	assert.equal(tailPage.cursor, null)
})

test('one scheduled purge clears a legacy overflow across multi-chunk seed restoration and unblocks appends', async () => {
	const { first, key, seq } = open(PAGINATION_LOG_LIMITS)
	const seed = seedRows(1_000_000, PAGINATION_LOG_LIMITS.seeded)
	const overflowCount = PAGINATION_LOG_LIMITS.appended + 50
	await a.rpush(key, ...seed, ...Array.from({ length: overflowCount }, (_, i) => legacy(PAGINATION_LOG_LIMITS.seeded + i + 1)))
	await a.set(seq, PAGINATION_LOG_LIMITS.seeded + overflowCount)

	const purged = await first.purgeAppended()
	assert.equal(purged.count, overflowCount)
	assert.deepEqual(
		purged.removed,
		Array.from({ length: PAGINATION_LOG_LIMITS.appended }, (_, i) => `log-${PAGINATION_LOG_LIMITS.seeded + 51 + i}`)
	)
	assert.deepEqual(await a.lrange(key, 0, -1), seed)
	assert.equal((await first.stats()).backlog, 0)
	assert.deepEqual(await first.purgeAppended(), { removed: [], count: 0 })

	const next = await first.append(fields(99))
	assert.equal(next.entry?.seq, PAGINATION_LOG_LIMITS.seeded + overflowCount + 1)
	assert.deepEqual(next.removed, [])
})

test('scheduled purge on visitor-only lists clears seed-state, preserves high-water seq when missing, and handles corrupt rows', async () => {
	// Case 1: seed == 0, over <= cap, missing :seq and one corrupt row.
	const small = open(limits)
	await a.rpush(small.key, 'not-json', legacy(301), legacy(302))
	const smallPurge = await small.first.purgeAppended()
	assert.deepEqual(smallPurge, { removed: ['log-301', 'log-302'], count: 3 })
	assert.equal(await a.exists(small.key), 0)
	assert.equal(await a.exists(small.prefix + ':seed-state'), 0)
	assert.equal(await a.ttl(small.prefix + ':seeded'), -1)
	const reseeded = await small.first.page(0, 10)
	assert.deepEqual(reseeded.data.map(r => r.seq), [1, 2, 3, 4, 5])
	const afterSmall = await small.first.append(fields(1))
	assert.ok(afterSmall.entry.seq > 302, `expected seq above removed ids and clock, got ${afterSmall.entry.seq}`)

	// Case 2: seed == 0, over > cap, missing :seq with future-clock id.
	const large = open(limits)
	const future = 8_000_000_000_000
	await a.rpush(large.key, ...Array.from({ length: 12 }, (_, i) => legacy(future + i)))
	const largePurge = await large.first.purgeAppended()
	assert.equal(largePurge.count, 12)
	assert.deepEqual(largePurge.removed, Array.from({ length: 5 }, (_, i) => `log-${future + 7 + i}`))
	assert.equal(await a.exists(large.key), 0)
	assert.equal(await a.exists(large.prefix + ':seed-state'), 0)
	const afterLarge = await large.first.append(fields(2))
	assert.equal(afterLarge.entry.seq, future + 12)
})

test('a racing scheduled purge and concurrent appends partition visitor rows without ghost entries', async () => {
	const { first, second, key } = open(limits)
	for (let i = 0; i < 5; i++) await first.append(fields(i))
	const [purged, appends] = await Promise.all([
		first.purgeAppended(),
		Promise.all(Array.from({ length: 5 }, (_, i) => second.append(fields(i))))
	])
	const kept = (await a.lrange(key, 5, -1)).map(raw => JSON.parse(raw).id)
	const observed = [...kept, ...purged.removed, ...appends.flatMap(r => r.removed)].sort()
	assert.deepEqual(observed, Array.from({ length: 10 }, (_, i) => 'log-' + (6 + i)).sort())
})
