import { test, expect } from '@playwright/test'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createRateLimit } from 'svelte-adapter-uws-extensions/redis/ratelimit'
import { RPC_SOURCE_BUDGET, anonymousRpcIdentity, rpcBudgetKey, rpcSourceBudgetKey, sourceDigest } from '../../src/lib/server/rpc-budget-key.js'
import { assertSafeE2ETarget, toWebSocketURL, toHandshakeOrigin } from '../../scripts/test-target.mjs'
import { callRpc } from './ws-rpc.js'
import { connect, visitor } from './visitor-sockets.js'

test('two replicas charge one anonymous principal and independent cookie-backed principals', async () => {
	test.skip(!process.env.INSTANCE_B || !process.env.REDIS_URL, 'requires the isolated cluster and its Redis')
	const origins = [process.env.BASE_URL, process.env.INSTANCE_B].map(url => assertSafeE2ETarget(url).origin)
	expect(origins[0]).not.toBe(origins[1])
	expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(process.env.REDIS_URL).hostname)
	const client = createRedisClient({ url: process.env.REDIS_URL })
	const observer = createRateLimit(client, { points: 100, interval: 10_000, keyBy: rpcBudgetKey })
	const balance = async (user) => (await observer.peek({ getUserData: () => user })).remaining
	async function visit(origin, cookie) {
		const url = toWebSocketURL(origin)
		const socket = new WebSocket(url, { origin: toHandshakeOrigin(url), headers: cookie ? { Cookie: cookie } : {} })
		try {
			await once(socket, 'open')
			return await callRpc(socket, 'demos/chaos/myChaosState', [])
		} finally { socket.terminate() }
	}
	async function issuance(origin) {
		const headers = process.env.METRICS_SCRAPE_TOKEN ? { 'x-scrape-token': process.env.METRICS_SCRAPE_TOKEN } : {}
		const reply = await fetch(origin + '/metrics', { headers })
		expect(reply.ok).toBe(true)
		const text = await reply.text()
		for (const result of ['source', 'minute', 'capacity', 'unconfirmed', 'source_capacity']) {
			expect(text).toContain('demo_identity_session_issuance_total{result="' + result + '"}')
		}
		const created = text.match(/^demo_identity_session_issuance_total\{result="created"\} (\d+)$/m)
		expect(created).toBeTruthy()
		const active = text.match(/^demo_identity_sessions (\d+)$/m)
		expect(active).toBeTruthy()
		const unconfirmed = text.match(/^demo_identity_sessions_unconfirmed (\d+)$/m)
		expect(unconfirmed).toBeTruthy()
		return { created: Number(created[1]), active: Number(active[1]), unconfirmed: Number(unconfirmed[1]) }
	}
	try {
		const before = await issuance(origins[0])
		const cookies = []
		for (const origin of origins) {
			const response = await fetch(origin + '/__data.json')
			expect(response.ok).toBe(true)
			const header = response.headers.getSetCookie().find(value => value.startsWith('identity='))
			expect(header).toBeTruthy()
			cookies.push(header.split(';', 1)[0])
		}
		expect(cookies[0]).not.toBe(cookies[1])
		const afterIssue = { created: before.created + 2, active: before.active + 2, unconfirmed: before.unconfirmed + 2 }
		for (const origin of origins) await expect.poll(() => issuance(origin)).toEqual(afterIssue)

		const secret = client.key('identity-source-secret')
		expect(await client.redis.exists(secret)).toBe(1)
		const digest = await sourceDigest(client.redis, secret, '127.0.0.1')
		const source = anonymousRpcIdentity({}, digest)
		const start = await balance(source)
		const first = await visit(origins[0])
		expect(await balance(source)).toBe(start - 1)
		const second = await visit(origins[1])
		expect(second.id).not.toBe(first.id)
		expect(await balance(source)).toBe(start - 2)

		const ownerA = await visit(origins[0], cookies[0])
		const ownerB = await visit(origins[1], cookies[1])
		expect(ownerA.id).not.toBe(ownerB.id)
		const remaining = await balance(ownerA)
		expect(await balance(ownerB)).toBe(remaining)
		expect((await visit(origins[1], cookies[0])).id).toBe(ownerA.id)
		expect(await balance(ownerA)).toBe(remaining - 1)
		expect(await balance(ownerB)).toBe(remaining)
		// Presenting both cookies on WebSocket upgrade promoted them out of probation.
		const afterConfirm = { created: before.created + 2, active: before.active + 2, unconfirmed: before.unconfirmed }
		await expect.poll(() => issuance(origins[1])).toEqual(afterConfirm)
		expect(await balance(source)).toBe(start - 2)
	} finally { await client.redis.quit() }
})

test('authenticated tenants and temporary visitors spend the same network allowance across workers', async ({ playwright }) => {
	test.skip(process.env.LOCAL_E2E !== '1' || !process.env.INSTANCE_B, 'requires isolated replica and Redis fixtures')
	const origins = [process.env.BASE_URL, process.env.INSTANCE_B].map(url => assertSafeE2ETarget(url).origin)
	const redisURL = new URL(process.env.REDIS_URL)
	expect(redisURL.hostname).toBe('127.0.0.1')
	const client = createRedisClient({ url: redisURL.href, autoShutdown: false })
	const network = createRateLimit(client, { ...RPC_SOURCE_BUDGET, tenant: () => null, keyBy: rpcSourceBudgetKey })
	const sockets = []
	try {
		const [cookieA, cookieB] = await Promise.all([
			visitor(playwright, origins[0], { tenant: 'acme' }),
			visitor(playwright, origins[1], { tenant: 'globex' })
		])
		const localAddress = '127.0.0.4'
		const [a, b, guest, otherNetwork] = await Promise.all([
			connect(origins[0], cookieA, sockets, { localAddress }),
			connect(origins[1], cookieB, sockets, { localAddress }),
			connect(origins[0], '', sockets, { localAddress }),
			connect(origins[1], cookieB, sockets, { localAddress: '127.0.0.5' })
		])
		const digest = await sourceDigest(client.redis, client.key('identity-source-secret'), localAddress)
		const budgetSocket = { getUserData: () => anonymousRpcIdentity({}, digest) }
		// Reserve capacity through the limiter so the browser only needs four
		// ordinary calls to cover success and refusal across both cookie modes.
		expect(await network.consume(budgetSocket, RPC_SOURCE_BUDGET.points - 3)).toMatchObject({ allowed: true, remaining: 3 })
		const read = socket => callRpc(socket.ws, 'demos/chaos/myChaosState', [])
		for (const socket of [a, b, guest]) await expect(read(socket)).resolves.toMatchObject({ running: false })
		await expect(read(a)).rejects.toMatchObject({ code: 'RATE_LIMITED' })
		await expect(read(otherNetwork)).resolves.toMatchObject({ running: false })
	} finally {
		for (const socket of sockets) socket.terminate()
		await client.redis.quit()
	}
})
