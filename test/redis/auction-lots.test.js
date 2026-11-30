import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { AUCTION_LIMITS, createAuctionLots, forgetSeller } from '../../src/lib/server/auction-lots.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
// Two connections stand in for two replicas sharing one Redis.
const replicaA = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const replicaB = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const lotsA = createAuctionLots(replicaA)
const lotsB = createAuctionLots(replicaB)
const sellers = []
after(async () => {
	await replicaA.del('demos:auctions:active', 'demos:auctions:expiry', 'demos:auctions:adoption', ...sellers.map((id) => `demos:auctions:seller:${id}`))
	await Promise.all([replicaA.quit(), replicaB.quit()])
})

function seller() {
	const id = randomUUID()
	sellers.push(id)
	return id
}

const lot = (sellerId) => ({ id: randomUUID(), sellerId, item: 'lot', bids: [] })

test('concurrent listings from one seller on two replicas stop at the cap', async () => {
	const sellerId = seller()
	const settleBy = 60_000
	const lots = Array.from({ length: 6 }, () => lot(sellerId))
	const outcomes = await Promise.all(lots.map((item, i) => (i % 2 ? lotsA : lotsB).list(item, settleBy)))
	assert.equal(outcomes.filter(Boolean).length, AUCTION_LIMITS.activePerSeller)
	const listed = lots.filter((_, i) => outcomes[i]).map((item) => item.id)
	const active = await replicaA.hmget('demos:auctions:active', ...lots.map((item) => item.id))
	assert.deepEqual(lots.map((item, i) => active[i] !== null), outcomes, 'only listed lots are active')
	assert.deepEqual((await replicaA.zrange(`demos:auctions:seller:${sellerId}`, 0, -1)).sort(), listed.sort())
	// Another seller is not affected.
	assert.equal(await lotsA.list(lot(seller()), settleBy), true)
})

test('the sequential fourth listing is refused and settling frees a slot', async () => {
	const sellerId = seller()
	const settleBy = 60_000
	const listed = []
	for (let i = 0; i < AUCTION_LIMITS.activePerSeller; i++) {
		const item = lot(sellerId)
		assert.equal(await lotsA.list(item, settleBy), true)
		listed.push(item)
	}
	assert.equal(await lotsB.list(lot(sellerId), settleBy), false)
	assert.equal(await lotsB.settle(listed[0]), true)
	assert.equal(await lotsB.settle(listed[0]), false)
	assert.equal(await lotsA.list(lot(sellerId), settleBy), true)
})

test('Redis expires both sides of an abandoned lot and a bid preserves the original deadline', async () => {
	const sellerId = seller()
	const item = lot(sellerId)
	assert.equal(await lotsA.list(item, 600), true)
	const hash = 'demos:auctions:active'
	const expires = () => replicaA.call('HPEXPIRETIME', hash, 'FIELDS', 1, item.id)
	const [initial] = await expires()
	const [seconds, micros] = await replicaB.time()
	const now = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000)
	assert.ok(initial > now && initial <= now + 600)
	assert.equal(await lotsB.update({ ...item, bids: [{ amount: 10 }] }), true)
	assert.deepEqual(await expires(), [initial])
	assert.equal(Number(await replicaA.zscore('demos:auctions:seller:' + sellerId, item.id)), initial)
	await new Promise(resolve => setTimeout(resolve, 650))
	assert.equal(await replicaA.hexists(hash, item.id), 0)
	assert.equal(await replicaB.zcard('demos:auctions:seller:' + sellerId), 0)
	assert.equal(await lotsB.update(item), false)
	assert.equal(await lotsA.settle(item), false)
	assert.ok((await lotsB.maintain()).includes(item.id), 'the expired row is announced to existing observers')
	assert.ok(!(await lotsA.maintain()).includes(item.id), 'a second worker does not announce it twice')
})

test('a bid update after the lot settled does not bring it back', async () => {
	const sellerId = seller()
	const item = lot(sellerId)
	await lotsA.list(item, 60_000)
	assert.equal(await lotsA.update({ ...item, bids: [{ amount: 5 }] }), true)
	await lotsB.settle(item)
	assert.equal(await lotsA.update({ ...item, bids: [{ amount: 9 }] }), false)
	assert.equal(await replicaA.hexists('demos:auctions:active', item.id), 0)
})

test('rolling adoption counts legacy plain fields, repairs old bid writes and preserves an erased seller index', async () => {
	const sellerId = seller()
	const hash = 'demos:auctions:active'
	const sellerKey = 'demos:auctions:seller:' + sellerId
	const old = [lot(sellerId), lot(sellerId), lot(sellerId)]
	old[1].item = 'original-\ud800'
	for (const item of old) await replicaA.hset(hash, item.id, JSON.stringify(item))
	await replicaB.zadd(sellerKey, Date.now() + 5000, old[0].id)
	await replicaB.del('demos:auctions:adoption')
	assert.equal(await lotsB.list(lot(sellerId), 1000), false)
	assert.deepEqual((await replicaA.zrange(sellerKey, 0, -1)).sort(), old.map(s => s.id).sort())
	const original = Number(await replicaA.zscore(sellerKey, old[0].id))
	assert.deepEqual(await replicaA.call('HPEXPIRETIME', hash, 'FIELDS', 1, old[0].id), [original])
	await replicaB.hset(hash, old[0].id, JSON.stringify({ ...old[0], bids: [{ amount: 20 }] }))
	assert.deepEqual(await replicaA.call('HPTTL', hash, 'FIELDS', 1, old[0].id), [-1])
	await lotsA.maintain()
	assert.deepEqual(await replicaA.call('HPEXPIRETIME', hash, 'FIELDS', 1, old[0].id), [original])
	assert.equal(await lotsA.settle(old[0]), true)
	assert.equal(await lotsB.list(lot(sellerId), 1000), true)
	assert.equal(await forgetSeller(replicaA, sellerId), 1)
	await lotsB.maintain()
	assert.equal(await replicaA.exists(sellerKey), 0)
	assert.equal(await replicaA.hexists(hash, old[1].id), 1)
})

test('worker clocks cannot release live capacity or extend the Redis lease', async t => {
	const sellerId = seller()
	const items = [lot(sellerId), lot(sellerId), lot(sellerId)]
	const original = Date.now()
	const clock = t.mock.method(Date, 'now', () => original - 3_600_000)
	for (const item of items) assert.equal(await lotsA.list(item, 10_000), true)
	clock.mock.mockImplementation(() => original + 3_600_000)
	assert.equal(await lotsB.list(lot(sellerId), 10_000), false)
	const ttl = await replicaB.pttl('demos:auctions:seller:' + sellerId)
	assert.ok(ttl > 0 && ttl <= 10_000)
	for (const item of items) assert.equal(await replicaB.hexists('demos:auctions:active', item.id), 1)
})

test('listing repairs a missing seller charge from active rows while background cleanup preserves erasure', async () => {
	const sellerId = seller()
	const sellerKey = 'demos:auctions:seller:' + sellerId
	const large = createAuctionLots(replicaB, { ...AUCTION_LIMITS, batch: 2 })
	const items = [lot(sellerId), lot(sellerId), lot(sellerId)]
	for (const item of items) await lotsA.list(item, 60_000)
	for (const store of [lotsA, large]) {
		await replicaA.del(sellerKey)
		await lotsA.maintain()
		assert.equal(await replicaB.exists(sellerKey), 0)
		assert.equal(await store.list(lot(sellerId), 60_000), false)
		assert.deepEqual((await replicaA.zrange(sellerKey, 0, -1)).sort(), items.map(item => item.id).sort())
	}
})

test('watched repair retains live charges ahead of legacy fields whose deadlines passed', async () => {
	const hash = 'demos:auctions:active'
	const expiry = 'demos:auctions:expiry'
	const sellerId = seller()
	const sellerKey = 'demos:auctions:seller:' + sellerId
	const items = Array.from({ length: 6 }, () => lot(sellerId))
	for (const item of items) await replicaA.hset(hash, item.id, JSON.stringify(item))
	// Index the first three IDs encountered by the verifier as past due.
	// Older writers could overwrite hash fields and clear native expiry.
	const found = []
	let cursor = '0'
	do {
		const page = await replicaA.call('HSCAN', hash, cursor, 'COUNT', 2, 'NOVALUES')
		cursor = page[0]
		for (const id of page[1]) if (items.some(item => item.id === id) && !found.includes(id)) found.push(id)
	} while (cursor !== '0')
	const [seconds] = await replicaA.time()
	assert.equal(found.length, 6)
	for (const [index, id] of found.entries()) {
		await replicaA.zadd(expiry, Number(seconds) * 1000 + (index < 3 ? -1000 : 60_000), id)
	}
	const watched = createAuctionLots(replicaB, { ...AUCTION_LIMITS, batch: 2 })
	assert.equal(await watched.list(lot(sellerId), 60_000), false)
	assert.deepEqual((await replicaA.zrange(sellerKey, 0, -1)).sort(), found.slice(3).sort())
})

test('equal-sized legacy substitutions cannot hide a fourth lot or recreate a forgotten seller index', async () => {
	const hash = 'demos:auctions:active'
	const expiry = 'demos:auctions:expiry'
	const large = createAuctionLots(replicaB, { ...AUCTION_LIMITS, batch: 2 })
	const subject = seller()
	for (let i = 0; i < 2; i++) await lotsA.list(lot(subject), 30_000)
	async function substitute(owner) {
		const replaced = lot(seller())
		await lotsA.list(replaced, 30_000)
		// A rolling settler knows the old hash and seller set. An older
		// listing has only the plain active row. Their two sizes still match.
		const newcomer = lot(owner)
		const transaction = replicaA.multi()
		transaction.hdel(hash, replaced.id)
		transaction.zrem('demos:auctions:seller:' + replaced.sellerId, replaced.id)
		transaction.hset(hash, newcomer.id, JSON.stringify(newcomer))
		await transaction.exec()
		assert.equal(await replicaA.zscore(expiry, newcomer.id), null)
		return newcomer
	}
	const third = await substitute(subject)
	assert.equal(await large.list(lot(subject), 30_000), false)
	assert.ok(await replicaB.zscore('demos:auctions:seller:' + subject, third.id))

	const old = lot(seller())
	await lotsA.list(old, 30_000)
	const stored = await substitute(old.sellerId)
	await forgetSeller(replicaB, old.sellerId)
	await lotsA.maintain()
	assert.equal(await replicaA.exists('demos:auctions:seller:' + old.sellerId), 0)
	assert.equal(await replicaA.hexists(hash, stored.id), 1)
	assert.ok(await replicaA.zscore(expiry, stored.id))
})
