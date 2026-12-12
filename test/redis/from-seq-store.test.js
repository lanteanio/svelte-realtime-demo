import assert from 'node:assert/strict'
import test from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { publishReplayRow, publishTick } from '../../src/lib/server/from-seq-store.js'

test('a lost tick reply cannot skip an event or let a late leader remove the next row', async t => {
	const url = process.env.REDIS_TEST_URL
	if (!url) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
	const store = createRedisClient({ url }).redis
	const counter = crypto.randomUUID()
	const rows = counter + ':rows'
	t.after(async () => {
		try { await store.del(counter, rows) } finally { await store.quit() }
	})
	const tick = (db, now, publish) => publishTick(db, counter, rows, 'evt-', now, 3, ['a', 'b'], publish)
	await store.set(counter, 105)
	const lost = {
		async eval(...args) {
			await store.eval(...args)
			throw new Error('lost reservation reply')
		}
	}
	await assert.rejects(tick(lost, 101, assert.fail), /lost reservation reply/)
	const saved = JSON.parse(await store.hget(rows, '106'))
	assert.deepEqual(saved, { id: 'evt-106', seq: 106, ts: 101, message: 'a #106', tier: 'live' })
	await tick(store, 102, async first => {
		assert.deepEqual(first, saved)
		// A new leader finishes the outstanding event, then loses the
		// reply for the next one before the first leader returns.
		await tick(store, 103, second => assert.deepEqual(second, first))
		await assert.rejects(tick(lost, 104, assert.fail), /lost reservation reply/)
	})
	const attempts = []
	for (const outcome of ['degraded', 'indeterminate', 'storage-rejected']) {
		await assert.rejects(tick(store, 105, row => publishReplayRow(['public', 'acme', 'globex'], scope => {
			attempts.push([scope, row.seq])
			return scope === 'acme' ? { outcome } : { outcome: 'committed', broadcasted: false }
		})), /every scope/)
	}
	assert.deepEqual(attempts, Array(3).fill([['public', 107], ['acme', 107], ['globex', 107]]).flat())
	const delivered = []
	for (let ts = 105; ts <= 107; ts++) await tick(store, ts, async row => {
		await publishReplayRow(['public', 'acme', 'globex'], () => ({ outcome: 'committed', broadcasted: false }))
		delivered.push(row.seq)
	})
	assert.deepEqual(delivered, [107, 108, 109])
	assert.deepEqual((await store.hkeys(rows)).sort(), ['107', '108', '109'])
	assert.equal(await store.get(counter), '109')
})
