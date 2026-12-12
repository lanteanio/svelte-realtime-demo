import { test, expect } from '@playwright/test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createRateLimit } from 'svelte-adapter-uws-extensions/redis/ratelimit'
import { RPC_SOURCE_BUDGET, anonymousRpcIdentity, rpcSourceBudgetKey, sourceDigest } from '../../src/lib/server/rpc-budget-key.js'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { callRpc } from './ws-rpc.js'
import { connect, envelopes, visitor } from './visitor-sockets.js'

test('authenticated tenants and temporary visitors spend the same network allowance', async ({ playwright, baseURL }, testInfo) => {
	test.skip(process.env.LOCAL_E2E !== '1', 'requires isolated server and Redis fixtures')
	const cluster = testInfo.project.name === 'cluster'
	const origins = [baseURL, cluster ? process.env.INSTANCE_B : baseURL].map(url => assertSafeE2ETarget(url).origin)
	if (cluster) expect(origins[0]).not.toBe(origins[1])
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
		const localAddress = '127.0.0.41'
		const [a, b, guest, otherNetwork] = await Promise.all([
			connect(origins[0], cookieA, sockets, { localAddress }),
			connect(origins[1], cookieB, sockets, { localAddress }),
			connect(origins[0], '', sockets, { localAddress }),
			connect(origins[1], cookieB, sockets, { localAddress: '127.0.0.42' })
		])
		const digest = await sourceDigest(client.redis, client.key('identity-source-secret'), localAddress)
		const budgetSocket = { getUserData: () => anonymousRpcIdentity({}, digest) }
		// Reserve capacity through the limiter so the browser only needs four
		// ordinary calls to cover success and refusal across both cookie modes.
		expect(await network.consume(budgetSocket, RPC_SOURCE_BUDGET.points - 3)).toMatchObject({ allowed: true, remaining: 3 })
		const read = socket => callRpc(socket.ws, 'demos/chaos/myChaosState', [])
		for (const socket of [a, b, guest]) await expect(read(socket)).resolves.toMatchObject({ running: false })
		await expect(read(a)).rejects.toMatchObject({ code: 'RATE_LIMITED' })
		const refusal = envelopes(a.frames).find(frame => frame?.topic === '__rpc' && frame.data?.code === 'RATE_LIMITED')
		expect(refusal?.data.error).toContain('network address')
		await expect(read(otherNetwork)).resolves.toMatchObject({ running: false })
	} finally {
		for (const socket of sockets) socket.terminate()
		await client.redis.quit()
	}
})
