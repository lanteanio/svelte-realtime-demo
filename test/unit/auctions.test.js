import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { AUCTION_LIMITS } from '../../src/lib/server/auction-lots.js'
import { isRedisAdmissionUnavailable, REDIS_BREAKER_RESET_MS } from '../../src/lib/server/redis-breakers.js'
import { readRedisSnapshot } from '../../src/lib/server/redis-snapshot.js'
import { publishToEveryScope } from '../../src/lib/server/tenants.js'

// Evaluate the real module with its imports replaced. The lot store's
// scripts run against real Redis in test/redis/auction-lots.test.js; here
// they record what createAuction asks of them.
/** @param {{ listed?: boolean, updated?: boolean, reply?: {pass?: boolean, amount?: number, bidderName?: string}, settleErrors?: number, online?: string[], offline?: string }} options */
async function auctionsModule({ listed = true, updated = true, reply = { pass: true }, settleErrors = 0, online, offline } = {}) {
	const calls = { listed: [], settled: [], updates: [], direct: [], published: [], pushes: [] }
	class LiveError extends Error { constructor(code, message) { super(message); this.code = code } }
	const lots = {
		time: async () => 12345,
		maintain: async () => [],
		list: async (lot, holdMs) => { calls.listed.push({ lot, holdMs }); return listed },
		update: async (lot) => { calls.updates.push(lot); return updated },
		settle: async (lot) => { calls.settled.push(lot.id); if (settleErrors-- > 0) throw Error("temporary settle failure"); return true }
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
	async function push({ userId }, _event, payload) {
		calls.pushes.push({ userId, payload })
		if (userId === offline) throw new LiveError('NOT_FOUND', 'No connected recipient')
		return reply
	}
	const profiles = ids => ids.filter(id => !online || online.includes(id)).map(id => ({ id, name: 'Verified bidder', color: '#007788' }))
	const deps = {
		setTimeout: (callback) => queueMicrotask(callback),
		live: Object.assign((handler) => handler, { stream: (_topic, loader) => loader, cron: (_schedule, _topic, handler) => handler, push }),
		LiveError,
		isRedisAdmissionUnavailable,
		REDIS_BREAKER_RESET_MS,
		readRedisSnapshot,
		TOPICS: { demoAuctionsActive: 'active', demoAuctionsRecent: 'recent' },
		redis,
		galleryPresence: {
			async pushRecipients(seller, limit, selected) {
				const ids = selected ?? online.filter(id => id !== seller).slice(0, limit)
				return profiles(ids)
			}
		},
		createAuctionLots: () => lots,
		publishToEveryScope,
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
	const ctx = {
		user: { id: 'a1111111-1111-4111-8111-111111111111', name: 'Seller', color: '#112233' },
		publish: (...args) => calls.published.push(args),
		tenant: () => ({ publish() {} })
	}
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
	const [{ lot, holdMs }] = calls.listed
	assert.equal(lot.sellerId, ctx.user.id)
	assert.equal(lot.startedAt, 12345)
	assert.equal(lot.deadlineAt, 12345 + args.durationSec * 1000)
	assert.equal(holdMs, args.durationSec * 1000 + 1500 + 30_000)
	assert.deepEqual(calls.settled, [lot.id])
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published.map(([topic, event]) => [topic, event]), [['active', 'created'], ['active', 'deleted'], ['recent', 'created']])
})

test('a bid updates the persisted lot and a sold run releases its seller slot before archiving', async () => {
	const { module, calls, ctx } = await auctionsModule({ reply: { amount: 40, bidderName: 'Bidder' } })
	const bidderId = crypto.randomUUID()
	const result = await module.createAuction(ctx, { ...args, recipientIds: [bidderId] })
	assert.equal(result.status, 'listed')
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(calls.updates.length, 1)
	assert.equal(calls.updates[0].bids[0].bidderId, bidderId)
	assert.deepEqual(calls.settled, [result.id])
	assert.deepEqual(calls.published.map(([topic, event]) => [topic, event]),
		[['active', 'created'], ['active', 'updated'], ['active', 'deleted'], ['recent', 'created']])
	const closed = calls.published.at(-1)[2]
	assert.equal(closed.status, 'sold')
	assert.equal(closed.winnerId, bidderId)
	assert.equal(closed.winnerName, 'Verified bidder')
	assert.equal(closed.winnerColor, '#007788')
	assert.equal(closed.soldPrice, 40)
})

test('a rejected bid update is never announced and the detached backstop retries a failed release', async () => {
	const { module, calls, ctx } = await auctionsModule({ updated: false, reply: { amount: 40 }, settleErrors: 1 })
	const result = await module.createAuction(ctx, { ...args, recipientIds: [crypto.randomUUID()] })
	await new Promise(resolve => setImmediate(resolve))
	assert.deepEqual(calls.settled, [result.id, result.id])
	assert.deepEqual(calls.published.map(([topic, event]) => [topic, event]), [['active', 'created'], ['active', 'deleted']])
})

test('a listing invites the replacement bidder even when the preview count did not change', async () => {
	const current = crypto.randomUUID(), departed = crypto.randomUUID()
	const { module, calls, ctx } = await auctionsModule({ online: [current], reply: { amount: 25 } })
	const result = await module.createAuction(ctx, { ...args, inviteOnline: true, recipientIds: [departed] })
	await new Promise(resolve => setImmediate(resolve))
	assert.deepEqual(calls.pushes.map(p => [p.userId, p.payload.bidderId]), [[current, current]])
	assert.equal(result.rosterChanged, true)
	assert.equal(result.recipientCount, 1)
	const closed = calls.published.at(-1)[2]
	assert.equal(closed.winnerId, current)
	assert.equal(closed.soldPrice, 25)
	assert.equal(closed.rosterChanged, true)
	assert.equal(closed.unanswered, 0)
})

test('named invitations skip departed bidders without choosing substitutes', async () => {
	const bidder = crypto.randomUUID()
	const { module, calls, ctx } = await auctionsModule({ online: [bidder, crypto.randomUUID()] })
	const result = await module.createAuction(ctx, { ...args, recipientIds: [bidder, crypto.randomUUID()] })
	assert.equal(result.status, 'listed')
	assert.equal(result.recipientCount, 1)
	assert.equal(result.rosterChanged, true)
	await new Promise(resolve => setImmediate(resolve))
	assert.deepEqual(calls.pushes.map(p => p.userId), [bidder])
	assert.equal(calls.published.at(-1)[2].unanswered, 0)

	const empty = await module.createAuction(ctx, { ...args, recipientIds: [crypto.randomUUID()] })
	assert.equal(empty.status, 'no-bidders')
	assert.equal(empty.rosterChanged, true)
	assert.equal(calls.pushes.length, 1)
})

test('failed invitations are counted separately from passes', async () => {
	const offline = crypto.randomUUID(), other = crypto.randomUUID()
	const { module, calls, ctx } = await auctionsModule({ online: [offline, other], offline })
	const result = await module.createAuction(ctx, { ...args, inviteOnline: true, recipientIds: [offline, other] })
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(result.rosterChanged, false)
	assert.equal(result.recipientCount, 2)
	const closed = calls.published.at(-1)[2]
	assert.equal(closed.status, 'no-sale')
	assert.equal(closed.unanswered, 1)
})

test('a creation publication failure and no-bid settlement failure both release the reservation', async () => {
	const failed = await auctionsModule()
	const emitted = []
	await assert.rejects(failed.module.createAuction({ ...failed.ctx, publish(topic, event) {
		emitted.push(event)
		if (event === 'created') throw Error('publish failed')
	} }, args), /publish failed/)
	assert.deepEqual(emitted, ['created', 'deleted'])
	assert.deepEqual(failed.calls.settled, [failed.calls.listed[0].lot.id])

	const retry = await auctionsModule({ settleErrors: 1 })
	await assert.rejects(retry.module.createAuction(retry.ctx, args), /temporary settle failure/)
	assert.deepEqual(retry.calls.settled, [retry.calls.listed[0].lot.id, retry.calls.listed[0].lot.id])
	assert.deepEqual(retry.calls.published.map(([topic, event]) => [topic, event]), [['active', 'created'], ['active', 'deleted']])
})
