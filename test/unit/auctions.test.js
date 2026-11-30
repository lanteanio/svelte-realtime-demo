import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { AUCTION_LIMITS } from '../../src/lib/server/auction-lots.js'

// Evaluate the real module with its imports replaced. The lot store's
// scripts run against real Redis in test/redis/auction-lots.test.js; here
// they record what createAuction asks of them.
async function auctionsModule({ listed = true } = {}) {
	const calls = { listed: [], settled: [], direct: [], published: [] }
	class LiveError extends Error { constructor(code, message) { super(message); this.code = code } }
	const lots = {
		list: async (lot, settleBy) => { calls.listed.push({ lot, settleBy }); return listed },
		update: async () => true,
		settle: async (lot) => { calls.settled.push(lot.id); return true }
	}
	// Direct commands only exist so that a handler bypassing the lot store
	// still runs and fails on its outcome rather than here. The active hash
	// reads empty, the way it does to concurrent callers that all check
	// before any of them writes.
	const record = (name, reply) => async () => { calls.direct.push(name); return reply }
	const pipeline = () => {
		const chain = { lpush: () => chain, lrange: () => chain, ltrim: () => chain, exec: async () => [[null, 1], [null, []], [null, 'OK']] }
		return chain
	}
	const redis = { redis: { hvals: record('hvals', []), hset: record('hset', 1), hdel: record('hdel', 1), hlen: record('hlen', 0), multi: pipeline } }
	const deps = {
		live: Object.assign((handler) => handler, { stream: (_topic, loader) => loader, push: async () => ({ pass: true }) }),
		LiveError,
		TOPICS: { demoAuctionsActive: 'active', demoAuctionsRecent: 'recent' },
		redis,
		createAuctionLots: () => lots,
		AUCTION_LIMITS
	}
	let source = readFileSync(new URL('../../src/live/demos/auctions.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter((node) => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = `auctionsTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	let module
	try {
		module = await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${source}`).toString('base64'))
	} finally { delete globalThis[key] }
	const ctx = { user: { id: 'a1111111-1111-4111-8111-111111111111', name: 'Seller', color: '#112233' }, publish: (...args) => calls.published.push(args) }
	return { module, calls, ctx }
}

const args = { item: 'Typewriter', startingPrice: 10, reservePrice: 20, durationSec: 5, recipientIds: [] }

test('a listing the per-seller store refuses is a validation error and announces nothing', async () => {
	const { module, calls, ctx } = await auctionsModule({ listed: false })
	await assert.rejects(module.createAuction(ctx, args), { code: 'VALIDATION', message: `max ${AUCTION_LIMITS.activePerSeller} active lots per seller` })
	assert.equal(calls.listed.length, 1)
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published, [])
})

test('a listing reserves its slot until after the run settles, and the settle releases it', async () => {
	const { module, calls, ctx } = await auctionsModule()
	const result = await module.createAuction(ctx, args)
	assert.equal(result.status, 'no-bidders')
	const [{ lot, settleBy }] = calls.listed
	assert.equal(lot.sellerId, ctx.user.id)
	assert.ok(settleBy > lot.deadlineAt, 'the reservation outlives the deadline the run settles at')
	assert.deepEqual(calls.settled, [lot.id])
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published.map(([topic, event]) => [topic, event]), [['active', 'created'], ['active', 'deleted'], ['recent', 'created']])
})
