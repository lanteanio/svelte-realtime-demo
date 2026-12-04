import { expect, test } from '@playwright/test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { connect, visitor } from './visitor-sockets.js'
import { callRpc } from './ws-rpc.js'

test('session capacity and the temporary identity notice follow the production Redis wiring', async ({ playwright, page, request, baseURL }) => {
	test.skip(process.env.LOCAL_E2E !== '1', 'uses the disposable local Redis harness')
	const url = new URL(process.env.REDIS_URL)
	expect(['127.0.0.1', 'localhost', '[::1]']).toContain(url.hostname)
	const store = createRedisClient({ url: url.href, autoShutdown: false })
	const { redis } = store
	const sockets = []
	const reservations = new Map()

	async function reserve(key, count) {
		const args = Array.from({ length: count }, () => [Date.now() + 60_000, crypto.randomUUID()])
		reservations.set(key, [...(reservations.get(key) ?? []), ...args.map(([, id]) => id)])
		await redis.zadd(key, ...args.flat())
	}

	try {
		const cookie = await visitor(playwright, baseURL)
		const id = cookie.slice('identity='.length)
		const session = store.key('identity-session:' + id)
		const source = await redis.hget(session, 'src')
		expect(source).toMatch(/^[a-f0-9]{64}$/)
		const retained = store.key('identity-session-src-slots:' + source)
		const probation = store.key('identity-session-src-unconfirmed:' + source)
		expect(Number(await redis.zscore(probation, id))).toBeGreaterThan(Date.now())
		expect(await redis.ttl(session)).toBeLessThanOrEqual(300)
		expect(await redis.ttl(session)).toBeGreaterThan(0)

		expect((await request.get('/__data.json', { headers: { Cookie: cookie } })).status()).toBe(200)
		expect(await redis.zscore(probation, id)).toBeNull()
		expect(await redis.ttl(session)).toBeGreaterThan(2_591_900)
		expect(Number(await redis.zscore(retained, id))).toBeGreaterThan(Date.now() + 2_591_900_000)

		// 120 confirmed slots fit inside the retained share. A full
		// probation share independently refuses an additional new session.
		await reserve(retained, 120)
		const editable = await visitor(playwright, baseURL, { tenant: 'acme' })
		const editableId = editable.slice('identity='.length)
		expect(await redis.hget(store.key('identity-session:' + editableId), 'tenant')).toBe('acme')
		expect(await redis.zscore(probation, editableId)).toBeNull()
		const socket = await connect(baseURL, editable, sockets)
		expect((await callRpc(socket.ws, 'demos/forget/forgetMe', [])).ok).toBe(true)
		expect(await redis.zscore(retained, editableId)).toBeNull()

		await reserve(probation, 120)
		await page.goto('/')
		await expect(page.getByTestId('temporary-identity')).toBeVisible()
		expect((await page.context().cookies()).some(value => value.name === 'identity')).toBe(false)
	} finally {
		for (const socket of sockets) socket.terminate()
		try {
			for (const [key, ids] of reservations) await redis.zrem(key, ...ids)
		} finally { await redis.quit() }
	}
})
