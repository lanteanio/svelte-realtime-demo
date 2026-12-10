import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { purchase } from '../../src/lib/server/flash-purchases.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
// Two connections stand in for two replicas sharing one Redis.
const replicaA = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const replicaB = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const used = []
after(async () => {
	if (used.length) await replicaA.del(...used)
	await Promise.all([replicaA.quit(), replicaB.quit()])
})

async function product(stock, generation = 7) {
	const prefix = `flash-test:${randomUUID()}`
	const keys = {
		stock: `${prefix}:stock`,
		sold: `${prefix}:sold`,
		revision: `${prefix}:revision`,
		sales: `${prefix}:sales`,
		generation: `${prefix}:generation`
	}
	used.push(...Object.values(keys))
	await replicaA.mset(keys.stock, stock, keys.sold, 0, keys.revision, 1)
	if (generation !== null) await replicaA.set(keys.generation, generation)
	return keys
}

// Built directly so the raw name reaches the script without page-side cleanup.
const sale = (buyerName) => ({
	id: randomUUID(),
	productId: 'phone',
	productName: 'Wireless earbuds',
	salePrice: 29,
	buyerId: randomUUID(),
	buyerName,
	buyerColor: '#888888',
	ts: Date.now()
})

async function state(keys) {
	const [stock, sold, revision] = await replicaA.mget(keys.stock, keys.sold, keys.revision)
	const rows = (await replicaA.lrange(keys.sales, 0, -1)).map((raw) => JSON.parse(raw))
	return { stock: Number(stock), sold: Number(sold), revision: Number(revision), rows }
}

test('a buyer name with a lone surrogate either leaves the product untouched or is recorded with its unit', async () => {
	for (const name of ['\ud800', 'visitor \udfff', '\udbff\ud800 x']) {
		const keys = await product(2)
		const bought = sale(name)
		let result
		let failure
		try { result = await purchase(replicaA, keys, bought, 30) } catch (error) { failure = error }
		const after = await state(keys)
		assert.equal(after.stock + after.sold, 2, 'stock and sold move together')
		assert.equal(after.rows.length, after.sold, `every unit sold has its sale row (${failure?.message ?? 'no error'})`)
		if (failure) {
			assert.deepEqual(after, { stock: 2, sold: 0, revision: 1, rows: [] })
			continue
		}
		assert.deepEqual(result, { stock: 1, sold: 1, revision: 2, generation: 7, evicted: [] })
		assert.deepEqual(after.rows, [{ ...bought, generation: 7 }])
	}
})

test('concurrent buyers on two replicas, some with lone surrogates, sell each unit once with one row', async () => {
	const keys = await product(3)
	const buyers = Array.from({ length: 8 }, (_, i) => sale(i % 2 ? `buyer ${i} \ud83d` : `buyer ${i} \ud83d\ude00`))
	const outcomes = await Promise.allSettled(buyers.map((bought, i) => purchase(i % 2 ? replicaA : replicaB, keys, bought, 30)))
	assert.deepEqual(outcomes.filter((outcome) => outcome.status === 'rejected').map((outcome) => outcome.reason?.message), [])
	const won = buyers.filter((_, i) => outcomes[i].value !== null)
	assert.equal(won.length, 3)
	const after = await state(keys)
	assert.deepEqual({ stock: after.stock, sold: after.sold, revision: after.revision }, { stock: 0, sold: 3, revision: 4 })
	assert.deepEqual(new Set(after.rows.map((row) => row.id)), new Set(won.map((bought) => bought.id)))
	for (const row of after.rows) {
		const bought = buyers.find((candidate) => candidate.id === row.id)
		assert.deepEqual(row, { ...bought, generation: 7 })
	}
})

test('a sold-out product refuses without writing', async () => {
	const keys = await product(0)
	assert.equal(await purchase(replicaA, keys, sale('late'), 30), null)
	assert.deepEqual(await state(keys), { stock: 0, sold: 0, revision: 1, rows: [] })
})

test('the sales list keeps the newest rows up to its cap and returns what it evicts', async () => {
	const keys = await product(5, null)
	const sales = [sale('first'), sale('second'), sale('third')]
	const results = []
	for (const bought of sales) results.push(await purchase(replicaA, keys, bought, 2))
	assert.deepEqual(results.map((result) => result.evicted.length), [0, 0, 1])
	assert.deepEqual(JSON.parse(results[2].evicted[0]), { ...sales[0], generation: 0 })
	const after = await state(keys)
	assert.deepEqual(after.rows, [{ ...sales[2], generation: 0 }, { ...sales[1], generation: 0 }])
	assert.deepEqual({ stock: after.stock, sold: after.sold, revision: after.revision }, { stock: 2, sold: 3, revision: 4 })
})
