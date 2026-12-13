import { test, expect } from '@playwright/test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createRateLimit } from 'svelte-adapter-uws-extensions/redis/ratelimit'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { rpcBudgetKey } from '../../src/lib/server/rpc-budget-key.js'
import { connect, visitor } from './visitor-sockets.js'
import { callRpc } from './ws-rpc.js'

test('both document snapshots consume the ordinary visitor allowance', async ({ playwright, baseURL }) => {
	test.skip(process.env.LOCAL_E2E !== '1' || !process.env.REDIS_URL, 'uses disposable local Redis')
	const origin = assertSafeE2ETarget(baseURL).origin
	expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(process.env.REDIS_URL).hostname)
	const client = createRedisClient({ url: process.env.REDIS_URL })
	const observer = createRateLimit(client, { points: 100, interval: 10_000, keyBy: rpcBudgetKey })
	const sockets = []
	try {
		const cookie = await visitor(playwright, origin)
		const { ws } = await connect(origin, cookie, sockets)
		const user = await callRpc(ws, 'demos/chaos/myChaosState', [])
		expect(user.id).toBeTruthy()
		const subject = { getUserData: () => user }
		// peek reports the balance after one hypothetical call.
		const remaining = async () => (await observer.peek(subject)).remaining + 1
		const editor = 'demos/collab-editor/editorDoc/__doc/sync'
		const kanban = 'demos/kanban/kanban/__doc/sync'
		const generation = slug => client.redis.get('demos:' + slug + ':doc:generation')
		const before = await remaining()
		await callRpc(ws, editor, [await generation('collab-editor'), null, 1])
		await callRpc(ws, kanban, [await generation('kanban'), null, 2])
		expect(await remaining()).toBe(before - 2)
		// Exhaust this disposable visitor's bucket directly, without generating traffic.
		expect((await observer.consume(subject, await remaining())).remaining).toBe(0)
		await expect(callRpc(ws, editor, [await generation('collab-editor'), null, 1])).rejects.toMatchObject({ code: 'RATE_LIMITED' })
	} finally {
		for (const ws of sockets) ws.terminate()
		await client.redis.quit()
	}
})
