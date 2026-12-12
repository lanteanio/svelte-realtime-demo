import { test, expect } from '@playwright/test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createTraceLog, traceLogKey } from '../../src/lib/server/forget-traces.js'
import { callRpc } from './ws-rpc.js'
import { connect, visitor } from './visitor-sockets.js'

// Forget me erases the identity in every scope, whichever tenant the calling
// session carries. One identity leaves traces under no tenant, Acme and
// Globex (switching its session's tenant between connections, as
// /demos/tenants does), then erases itself from one of them. What is read
// back, straight from the harness Redis:
// - the identity's trace log,
// - the forget draft's cached result and its per-scope owner index (the
//   framework's idempotency state, one index key per scope),
// - its membership in the privacy demo's round sets.
// A second identity with the same traces under Acme must keep all of them.
// Other surfaces (presence, push) are not looked at here: their entries go
// with the sockets the erasure closes.

test.skip(process.env.LOCAL_E2E !== '1', 'reads the local harness Redis')

const SCOPES = [null, 'acme', 'globex']
const label = (tenant) => tenant ?? 'no tenant'

function harnessRedis() {
	const raw = process.env.REDIS_URL
	if (!raw || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(raw).hostname)) throw new Error('loopback Redis required')
	return createRedisClient({ url: raw, autoShutdown: false }).redis
}

async function switchTenant(request, baseURL, cookie, tenant) {
	const response = await request.post(new URL('/api/demos/set-tenant', baseURL).href, { headers: { Cookie: cookie }, data: { tenant } })
	expect(response.status()).toBe(200)
}

/** Leave the forget demo's traces, its draft and a mood, from a socket of `tenant`. */
async function leaveEverything(request, baseURL, cookie, tenant, sockets) {
	await switchTenant(request, baseURL, cookie, tenant)
	const socket = await connect(baseURL, cookie, sockets)
	await callRpc(socket.ws, 'demos/forget/leaveTraces', [])
	await callRpc(socket.ws, 'demos/forget/saveDraft', [])
	await callRpc(socket.ws, 'demos/privacy/submitMood', [4])
	socket.ws.close()
	await socket.closed
}

async function identityOf(redis, cookie) {
	const id = await redis.hget(`identity-session:${cookie.slice('identity='.length)}`, 'id')
	expect(id).toMatch(/^[0-9a-f-]{36}$/)
	return id
}

async function stateOf(redis, id) {
	const draftKeys = (await redis.keys('demos:forget:idemp:*')).filter((key) => key.includes(id))
	let rounds = 0
	for (const key of await redis.keys('demos:privacy:contributors:*')) rounds += await redis.sismember(key, id)
	return {
		log: await redis.llen(`demos:forget:log:${id}`),
		draftScopes: SCOPES.filter((tenant) => draftKeys.includes(`demos:forget:idemp:byuser:v2\0${tenant ?? ''}\0${id}`)),
		draftKeys: draftKeys.length,
		rounds
	}
}

test('trace charges follow the socket network for saved and temporary visitors', async ({ playwright, baseURL }) => {
	const redis = harnessRedis()
	const store = createTraceLog(redis)
	const sockets = []
	const ids = []
	try {
		const cookie = await visitor(playwright, baseURL)
		const digests = []
		// The cookie was issued on .1. Connect from .2 to distinguish the
		// socket peer's charge from the original session's network.
		for (const [credential, localAddress] of [[cookie, '127.0.0.2'], ['', '127.0.0.1'], ['', '127.0.0.2']]) {
			const socket = await connect(baseURL, credential, sockets, { localAddress })
			const { id } = await callRpc(socket.ws, 'demos/forget/erasureSubject', [])
			ids.push(id)
			expect(await callRpc(socket.ws, 'demos/forget/leaveTraces', [])).toMatchObject({ added: 3, total: 3 })
			digests.push(await redis.hget('demos:forget:trace-index:owners', traceLogKey(id)))
		}
		expect(ids[0]).toBe(await identityOf(redis, cookie))
		expect(new Set(ids).size).toBe(3)
		for (const digest of digests) expect(digest).toMatch(/^[a-f0-9]{64}$/)
		expect(digests[1]).not.toBe(digests[0])
		expect(digests[2]).toBe(digests[0])
	} finally {
		for (const ws of sockets) ws.terminate()
		try { await Promise.all(ids.map(id => store.erase(id))) }
		finally { await redis.quit() }
	}
})

test.describe('forget me erases every tenant scope', () => {
	for (const from of SCOPES) {
		test(`one erasure from ${label(from)} clears the identity under every tenant`, async ({ request, playwright, baseURL }) => {
			const redis = harnessRedis()
			const sockets = []
			try {
				const cookie = await visitor(playwright, baseURL)
				const strangerCookie = await visitor(playwright, baseURL, { tenant: 'acme' })
				const id = await identityOf(redis, cookie)
				const stranger = await identityOf(redis, strangerCookie)
				for (const tenant of SCOPES) await leaveEverything(request, baseURL, cookie, tenant, sockets)
				await leaveEverything(request, baseURL, strangerCookie, 'acme', sockets)

				const before = await stateOf(redis, id)
				expect(before.log).toBe(9)
				expect(before.draftScopes).toEqual(SCOPES)
				expect(before.rounds).toBeGreaterThan(0)

				await switchTenant(request, baseURL, cookie, from)
				const caller = await connect(baseURL, cookie, sockets)
				const result = await callRpc(caller.ws, 'demos/forget/forgetMe', [])
				expect(result.ok).toBe(true)
				expect(await stateOf(redis, id)).toEqual({ log: 0, draftScopes: [], draftKeys: 0, rounds: 0 })
				expect(result.scopes.map((scope) => scope.tenantId)).toEqual(SCOPES)
				expect(result.surfaces.appDemoLog).toBe(9)
				expect(result.surfaces.privacyRound).toBeGreaterThan(0)

				// Positive control: the other identity keeps everything it left.
				const kept = await stateOf(redis, stranger)
				expect(kept.log).toBe(3)
				expect(kept.draftScopes).toEqual(['acme'])
				expect(kept.rounds).toBeGreaterThan(0)
			} finally {
				for (const ws of sockets) ws.terminate()
				await redis.quit()
			}
		})
	}
})

test('erasure removes cached RPC results, rate buckets, coupon membership and seller reservations for one visitor', async ({ request, playwright, baseURL }) => {
	const redis = harnessRedis()
	const sockets = []
	async function leaveRecords(bidderId) {
		const cookie = await visitor(playwright, baseURL, { tenant: 'acme' })
		const id = await identityOf(redis, cookie)
		const socket = await connect(baseURL, cookie, sockets)
		const key = { idempotencyKey: id }
		await callRpc(socket.ws, 'demos/chat/sendMessage', ['general', 'A message'], key)
		await callRpc(socket.ws, 'demos/offline/addEntry', ['Guestbook entry'], key)
		await callRpc(socket.ws, 'demos/checkout/placeOrder', [], key)
		await callRpc(socket.ws, 'demos/flash-sales/claimCoupon', [])
		const lot = await callRpc(socket.ws, 'demos/auctions/createAuction', [{
			item: 'Lamp', startingPrice: 1, reservePrice: 2, durationSec: 30, recipientIds: [bidderId]
		}])
		expect(lot.status).toBe('listed')
		socket.ws.close()
		await socket.closed

		const keys = []
		for (const family of ['chat', 'offline', 'checkout', 'flash']) {
			const stored = (await redis.keys(`demos:${family}:idemp:*`)).filter(name => name.includes(id))
			expect(stored, family).toHaveLength(2)
			expect(stored.some(name => name.includes('byuser:v2'))).toBe(true)
			keys.push(...stored)
		}
		const seller = `demos:auctions:seller:${id}`
		expect(await redis.zcard(seller)).toBe(1)
		expect(await redis.sismember('demos:flash:coupons:holders', id)).toBe(1)
		// The limiter's generic purge also accepts a bare identity principal.
		const all = await redis.keys(`*${id}*`)
		const bucket = all.find(name => name.endsWith(',"user:' + id + '"]'))
		expect(bucket, 'identified RPC budget').toBeTruthy()
		const bare = bucket.replace('user:' + id, id)
		expect(await redis.copy(bucket, bare)).toBe(1)
		return { cookie, id, lotId: lot.id, keys: [...keys, seller, bucket, bare] }
	}
	try {
		const bidderCookie = await visitor(playwright, baseURL, { tenant: 'acme' })
		const bidderId = await identityOf(redis, bidderCookie)
		await connect(baseURL, bidderCookie, sockets)
		const subject = await leaveRecords(bidderId)
		const stranger = await leaveRecords(bidderId)
		const pool = await redis.get('demos:flash:coupons:pool')
		await switchTenant(request, baseURL, subject.cookie, 'globex')
		const caller = await connect(baseURL, subject.cookie, sockets)
		const result = await callRpc(caller.ws, 'demos/forget/forgetMe', [])
		expect(result.ok).toBe(true)
		expect(result.surfaces.flashCouponHolder).toBe(1)
		expect(result.surfaces.auctionSeller).toBe(1)
		expect(await redis.exists(...subject.keys)).toBe(0)
		expect(await redis.sismember('demos:flash:coupons:holders', subject.id)).toBe(0)
		expect(await redis.get('demos:flash:coupons:pool')).toBe(pool)
		expect(await redis.hexists('demos:auctions:active', subject.lotId)).toBe(1)
		expect(await redis.exists(...stranger.keys)).toBe(stranger.keys.length)
		expect(await redis.sismember('demos:flash:coupons:holders', stranger.id)).toBe(1)
	} finally {
		for (const ws of sockets) ws.terminate()
		await redis.quit()
	}
})

test('a full retained trace log reports FULL and its storage and erasure metrics', async ({ request, playwright, baseURL }) => {
	const redis = harnessRedis()
	const sockets = []
	const headers = process.env.METRICS_SCRAPE_TOKEN ? { 'x-scrape-token': process.env.METRICS_SCRAPE_TOKEN } : {}
	async function metrics() {
		const response = await request.get('/metrics', { headers })
		expect(response.status()).toBe(200)
		const lines = (await response.text()).split('\n')
		return Object.fromEntries(lines.filter(line => line.startsWith('demo_forget_trace_')).map(line => {
			const [name, sample] = line.split(' ')
			return [name, Number(sample)]
		}))
	}
	try {
		const cookie = await visitor(playwright, baseURL)
		const id = await identityOf(redis, cookie)
		const log = `demos:forget:log:${id}`
		const socket = await connect(baseURL, cookie, sockets)
		await createTraceLog(redis).reconcileAfterDrain()
		const before = await metrics()
		// One legacy fixture fills the configured visitor row budget.
		const row = JSON.stringify({ ts: Date.now() - 1500, action: 'trace' })
		await redis.rpush(log, ...Array(96).fill(row))
		await expect(callRpc(socket.ws, 'demos/forget/leaveTraces', [])).rejects.toMatchObject({ code: 'FULL' })
		expect(await redis.llen(log)).toBe(96)
		await expect.poll(async () => {
			const current = await metrics()
			return current.demo_forget_trace_cutover_complete === 1
				&& current.demo_forget_trace_capacity_rejections_total > (before.demo_forget_trace_capacity_rejections_total ?? 0)
				&& current.demo_forget_trace_rows >= 96 && current.demo_forget_trace_bytes >= 96 * Buffer.byteLength(row)
				&& current.demo_forget_trace_logs >= 1 && current.demo_forget_trace_oldest_seconds >= 1
		}).toBe(true)
		const result = await callRpc(socket.ws, 'demos/forget/forgetMe', [])
		expect(result.surfaces.appDemoLog).toBe(96)
		expect(await redis.exists(log)).toBe(0)
		await expect.poll(async () => (await metrics()).demo_forget_trace_erasure_seconds_count ?? 0)
			.toBeGreaterThan(before.demo_forget_trace_erasure_seconds_count ?? 0)
	} finally {
		for (const ws of sockets) ws.terminate()
		await redis.quit()
	}
})
