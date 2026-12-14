import { expect, test } from '@playwright/test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { isLoopbackHttpsURL } from '../../scripts/e2e-browser.mjs'
import { connect, visitor } from './visitor-sockets.js'
import { localWorker } from './local-worker.js'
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
		const fleet = store.key('identity-session-slots')
		const minute = 60 * 1000
		const hour = 60 * minute
		const day = 24 * hour

		async function redisNow() {
			const [seconds, micros] = await redis.time()
			return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000)
		}

		async function expectExpiry(stage, lifetime) {
			expect(await redis.hget(session, 'expiry_stage')).toBe(stage)
			const expires = Number(await redis.call('PEXPIRETIME', session))
			const remaining = expires - await redisNow()
			expect(remaining).toBeGreaterThan(lifetime - 5000)
			expect(remaining).toBeLessThanOrEqual(lifetime)
			expect(Number(await redis.zscore(retained, id))).toBe(expires)
			expect(Number(await redis.zscore(fleet, id))).toBe(expires)
		}

		expect(Number(await redis.zscore(probation, id))).toBeGreaterThan(Date.now())
		await expectExpiry('0', 5 * minute)

		expect((await request.get('/__data.json', { headers: { Cookie: cookie } })).status()).toBe(200)
		expect(await redis.zscore(probation, id)).toBeNull()
		await expectExpiry('1', hour)
		const confirmed = await redis.hget(session, 'expiry_since')
		await connect(baseURL, cookie, sockets)
		await expectExpiry('1', hour)
		expect(await redis.hget(session, 'expiry_since')).toBe(confirmed)

		await redis.hset(session, 'expiry_since', await redisNow() - 30 * minute)
		await connect(baseURL, cookie, sockets)
		await expectExpiry('2', day)
		await redis.hset(session, 'expiry_since', await redisNow() - 12 * hour)
		const update = await request.post('/api/demos/set-tenant', { headers: { Cookie: cookie }, data: { tenant: 'globex' } })
		expect(update.status()).toBe(200)
		await expectExpiry('3', 30 * day)
		expect(await redis.hget(session, 'tenant')).toBe('globex')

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
		await expect(page.getByTestId('temporary-identity')).toContainText('You share board and chat limits with other visitors on your network.')
		expect((await page.context().cookies()).some(value => value.name === 'identity')).toBe(false)
	} finally {
		for (const socket of sockets) socket.terminate()
		try {
			for (const [key, ids] of reservations) await redis.zrem(key, ...ids)
		} finally { await redis.quit() }
	}
})

test('one connected visitor keeps its session while navigating between pages', async ({ page, baseURL }) => {
	test.skip(!process.env.LOCAL_E2E_BUILD, 'uses the local main harness production build')
	const url = new URL(process.env.REDIS_URL)
	expect(url.hostname).toBe('127.0.0.1')
	const store = createRedisClient({ url: url.href, autoShutdown: false })
	const { redis } = store
	let worker
	const sockets = []
	page.on('websocket', socket => sockets.push(socket))
	try {
		worker = await localWorker({ fastRenewal: true, tls: isLoopbackHttpsURL(baseURL ?? '') })
		await page.goto(worker.origin + '/demos/chat')
		await expect(page.getByRole('button', { name: 'Connection status: Live updates connected' })).toBeVisible()
		const cookie = (await page.context().cookies()).find(value => value.name === 'identity')
		expect(cookie).toBeDefined()
		const session = store.key('identity-session:' + cookie.value)
		const expiry = async () => Number(await redis.call('PEXPIRETIME', session))
		await expect.poll(() => redis.hget(session, 'expiry_stage')).toBe('1')
		await expect(page.getByTestId('temporary-identity')).toHaveCount(0)
		const name = await page.getByTestId('visitor-name').innerText()
		expect(sockets).toHaveLength(1)

		await page.getByTestId('room-link-general').click()
		await expect(page).toHaveURL(/\/demos\/chat\/general$/)
		const before = await expiry()
		await expect.poll(expiry, { timeout: 12_000 }).toBeGreaterThan(before + 1_000)
		await expect(page.getByTestId('visitor-name')).toHaveText(name)
		expect(sockets).toHaveLength(1)
		expect(sockets[0].isClosed()).toBe(false)
	} finally {
		await Promise.all([worker?.stop(), redis.quit()])
	}
})
