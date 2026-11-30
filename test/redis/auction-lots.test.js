import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { AUCTION_LIMITS, createAuctionLots } from '../../src/lib/server/auction-lots.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
// Two connections stand in for two replicas sharing one Redis.
const replicaA = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const replicaB = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const lotsA = createAuctionLots(replicaA)
const lotsB = createAuctionLots(replicaB)
const sellers = []
after(async () => {
	await replicaA.del('demos:auctions:active', ...sellers.map((id) => `demos:auctions:seller:${id}`))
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
	const settleBy = Date.now() + 60_000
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
	const settleBy = Date.now() + 60_000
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

test('a reservation past its settle time no longer counts', async () => {
	const sellerId = seller()
	const now = Date.now()
	for (let i = 0; i < AUCTION_LIMITS.activePerSeller; i++) await lotsA.list(lot(sellerId), now + 5000, now)
	assert.equal(await lotsA.list(lot(sellerId), now + 60_000, now), false)
	assert.equal(await lotsA.list(lot(sellerId), now + 60_000, now + 5001), true)
	const ttl = await replicaA.pttl(`demos:auctions:seller:${sellerId}`)
	assert.ok(ttl > 0 && ttl <= 60_000, `reservation set expires with its latest lot, pttl ${ttl}`)
})

test('a bid update after the lot settled does not bring it back', async () => {
	const sellerId = seller()
	const item = lot(sellerId)
	await lotsA.list(item, Date.now() + 60_000)
	assert.equal(await lotsA.update({ ...item, bids: [{ amount: 5 }] }), true)
	await lotsB.settle(item)
	assert.equal(await lotsA.update({ ...item, bids: [{ amount: 9 }] }), false)
	assert.equal(await replicaA.hexists('demos:auctions:active', item.id), 0)
})
