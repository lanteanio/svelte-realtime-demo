/**
 * Runtime verification of the exact shipped WebSocket admission limits.
 *
 * Runs under `npm run test:e2e:admission` (`node scripts/run-local-e2e.mjs admission`),
 * which builds WITHOUT `SRD_LOCAL_LOAD_TEST=1` so the servers run with the exact
 * deployable configuration from `scripts/websocket-admission.mjs`:
 * - 100 upgrades / 10s per address per worker (400 / 10s across 4 replicas)
 * - 80 live sockets per source per worker
 * - 2,000 live sockets per worker (8,000 across 4 replicas)
 * - 128 concurrent handshakes, 64 upgrades/tick, 128 deferred
 */

import { test, expect } from '@playwright/test'
import { WebSocket } from 'ws'
import { assertSafeE2ETarget, toWebSocketURL, toHandshakeOrigin } from '../../scripts/test-target.mjs'
import { visitor } from './visitor-sockets.js'
import { callRpc } from './ws-rpc.js'

// Pin the shipped admission contract directly instead of importing the module
// under test, so changing either limit in scripts/websocket-admission.mjs or
// svelte.config.js fails this runtime suite on its own.
const EXPECTED_UPGRADE_RATE_LIMIT = 100
const EXPECTED_SOURCE_CONNECTIONS = 80
const EXPECTED_MAX_CONNECTIONS = 2000
const WORKER_A = assertSafeE2ETarget(process.env.BASE_URL || 'http://127.0.0.1:3091', {}).href.replace(/\/$/, '')
const WORKER_B = assertSafeE2ETarget(process.env.INSTANCE_B || 'http://127.0.0.1:3092', {}).href.replace(/\/$/, '')

/**
 * Attempt one WebSocket upgrade from an explicit loopback `localAddress`.
 * Returns `{ status, body, socket }`. When `hold` is false, a 101 socket is
 * closed immediately after opening.
 *
 * @param {string} baseUrl
 * @param {{ origin?: string, localAddress?: string, hold?: boolean, cookie?: string, waitForClose?: boolean }} [options]
 * @returns {Promise<{ status: number, body: string, socket: WebSocket | null, closeCode?: number, closeReason?: string }>}
 */
function attemptUpgrade(baseUrl, { origin, localAddress, hold = false, cookie, waitForClose = false } = {}) {
	const wsUrl = toWebSocketURL(baseUrl)
	const resolvedOrigin = origin === undefined ? toHandshakeOrigin(wsUrl) : origin
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(wsUrl, {
			...(resolvedOrigin ? { origin: resolvedOrigin } : {}),
			...(localAddress ? { localAddress } : {}),
			...(cookie ? { headers: { Cookie: cookie } } : {}),
			handshakeTimeout: 10_000,
			rejectUnauthorized: false
		})
		let settled = false
		const settle = (value) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			resolve(value)
		}
		const timer = setTimeout(() => {
			socket.terminate()
			if (!settled) {
				settled = true
				reject(new Error(`upgrade to ${wsUrl} timed out`))
			}
		}, 15_000)
		timer.unref?.()

		if (waitForClose) socket.once('close', (closeCode, reason) => {
			settle({ status: 101, body: '', socket: null, closeCode, closeReason: String(reason) })
		})
		socket.on('open', () => {
			if (waitForClose) return
			if (hold) {
				settle({ status: 101, body: '', socket })
			} else {
				socket.once('close', () => settle({ status: 101, body: '', socket: null }))
				socket.close()
			}
		})
		socket.on('unexpected-response', (_request, response) => {
			const chunks = []
			response.on('data', (chunk) => chunks.push(chunk))
			response.on('end', () => {
				settle({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), socket: null })
			})
			response.on('error', () => {
				settle({ status: response.statusCode ?? 0, body: '', socket: null })
			})
		})
		socket.on('error', () => {
			settle({ status: 0, body: '', socket: null })
		})
	})
}

async function closeAll(sockets) {
	await Promise.all(sockets.map((socket) => new Promise((resolve) => {
		if (socket.readyState === WebSocket.CLOSED) return resolve()
		socket.once('close', resolve)
		socket.terminate()
	})))
}

test.describe('shipped WebSocket admission policy', () => {
	test.beforeAll(() => {
		if (process.env.LOCAL_E2E !== '1' || !process.env.BASE_URL || !process.env.INSTANCE_B || WORKER_A === WORKER_B) {
			throw new Error('Run npm run test:e2e:admission to start two local workers with the shipped limits.')
		}
	})

	test('enforces the shipped 100/10s per-address per-worker upgrade limit, isolates workers/peers, and recovers', async ({ request }) => {
		test.setTimeout(45_000)
		const addr = '127.0.0.2'
		const otherAddr = '127.0.0.3'

		// Churn 100 sequential open/close upgrades from one address against worker A.
		for (let i = 0; i < EXPECTED_UPGRADE_RATE_LIMIT; i++) {
			const result = await attemptUpgrade(WORKER_A, { localAddress: addr })
			expect(result.status, `upgrade ${i + 1} of ${EXPECTED_UPGRADE_RATE_LIMIT}`).toBe(101)
		}

		// The 101st upgrade within the 10-second sliding window is refused with 429.
		const refused = await attemptUpgrade(WORKER_A, { localAddress: addr })
		expect(refused.status).toBe(429)
		expect(refused.body).toContain('Too many upgrade requests')

		// Multi-replica per-worker interpretation: worker B still admits the same address.
		const onWorkerB = await attemptUpgrade(WORKER_B, { localAddress: addr })
		expect(onWorkerB.status).toBe(101)

		// Per-address isolation: a distinct peer address is still admitted by worker A.
		const otherPeer = await attemptUpgrade(WORKER_A, { localAddress: otherAddr })
		expect(otherPeer.status).toBe(101)

		// Telemetry contract: /metrics exports hook-level 401 refusals and does not
		// export adapter-level 429 refusals because websocket.metrics is unset.
		const token = process.env.METRICS_SCRAPE_TOKEN
		const originless = await attemptUpgrade(WORKER_A, { origin: '', localAddress: '127.0.0.4' })
		expect(originless.status).toBe(401)
		const metricsRes = await request.get(`${WORKER_A}/metrics`, {
			headers: token ? { 'x-scrape-token': token } : {}
		})
		expect(metricsRes.status()).toBe(200)
		const body = await metricsRes.text()
		expect(body).toMatch(/^ws_upgrade_refused_total\{[^}]*reason="originless_refused"[^}]*\}\s+[1-9]/m)
		expect(body).not.toContain('ip_rate_limit')

		// Legitimate reconnect once the 10-second sliding window clears.
		await expect.poll(
			async () => (await attemptUpgrade(WORKER_A, { localAddress: addr })).status,
			{ timeout: 15_000, intervals: [500, 1000] }
		).toBe(101)
	})

	test('shares the source limit, explains refusal and reconnects when a slot opens', async ({ playwright, request, page }) => {
		test.setTimeout(45_000)
		const localAddress = '127.0.0.1'
		const cookie = await visitor(playwright, WORKER_A)
		const held = []
		try {
			for (let offset = 0; offset < EXPECTED_SOURCE_CONNECTIONS; offset += 20) {
				const batch = await Promise.all(Array.from({ length: 20 }, (_, i) =>
					attemptUpgrade(WORKER_A, { localAddress, hold: true, cookie: i % 2 === 0 ? cookie : undefined })
				))
				for (const item of batch) if (item.socket) held.push(item.socket)
				expect(batch.map(item => item.status)).toEqual(Array(20).fill(101))
			}
			expect(held).toHaveLength(EXPECTED_SOURCE_CONNECTIONS)
			const [identified, sameIdentity, anonymous] = await Promise.all([held.at(-2), held.at(-4), held.at(-1)].map(socket =>
				callRpc(socket, 'demos/forget/erasureSubject', [])
			))
			expect(identified.id).toBeTruthy()
			expect(sameIdentity.id).toBe(identified.id)
			expect(anonymous.id).toBeTruthy()
			expect(anonymous.id).not.toBe(identified.id)
			const refused = { status: 101, closeCode: 1013, closeReason: 'network_connection_limit' }
			expect(await attemptUpgrade(WORKER_A, { localAddress, cookie, waitForClose: true })).toMatchObject(refused)
			expect(await attemptUpgrade(WORKER_A, { localAddress, waitForClose: true })).toMatchObject(refused)
			expect((await attemptUpgrade(WORKER_A, { localAddress: '127.0.0.6' })).status).toBe(101)
			expect((await attemptUpgrade(WORKER_B, { localAddress })).status).toBe(101)

			const token = process.env.METRICS_SCRAPE_TOKEN
			const metrics = await request.get(`${WORKER_A}/metrics`, { headers: token ? { 'x-scrape-token': token } : {} })
			expect(metrics.status()).toBe(200)
			expect(await metrics.text()).toMatch(/^ws_source_open_refused_total\s+2$/m)

			// A single refusal cannot reveal reconnect backoff accumulating.
			// Hold every permit through the initial close and five more attempts.
			let closed = 0
			page.on('websocket', socket => {
				if (new URL(socket.url()).pathname === '/ws') socket.on('close', () => { closed++ })
			})
			await page.goto(WORKER_A)
			const banner = page.getByTestId('network-connection-refused')
			await expect(banner).toContainText('Your network has reached its live connection limit')
			await expect.poll(() => closed, { timeout: 24_000, intervals: [100] }).toBeGreaterThanOrEqual(6)
			await expect(banner).toBeVisible()
			const afterRetries = await request.get(`${WORKER_A}/metrics`, { headers: token ? { 'x-scrape-token': token } : {} })
			expect(afterRetries.status()).toBe(200)
			const count = (await afterRetries.text()).match(/^ws_source_open_refused_total\s+(\d+)$/m)
			expect(Number(count?.[1])).toBeGreaterThanOrEqual(2 + 6)
			await closeAll([held.pop()])
			await expect(page.getByRole('button', { name: 'Connection status: Live updates connected' })).toBeVisible({ timeout: 5000 })
			await expect(banner).toHaveCount(0)
			await page.close()
		} finally {
			await closeAll(held)
		}
	})

	test('enforces the shipped 2000 live-connection ceiling per worker, isolates worker B, and frees permits on close', async () => {
		test.setTimeout(90_000)
		const target = EXPECTED_MAX_CONNECTIONS
		const perAddress = 80
		const addressCount = target / perAddress
		expect(Number.isInteger(addressCount)).toBe(true)

		const held = []
		try {
			// Open and hold 2,000 sockets across 25 loopback addresses (80 each,
			// below the 100/10s rate limit) in small batches of 20 (below the
			// 128 maxConcurrent and 64 perTickBudget handshake caps) so only the
			// live-connection ceiling is exercised.
			for (let a = 0; a < addressCount; a++) {
				const localAddress = `127.0.0.${10 + a}`
				for (let offset = 0; offset < perAddress; offset += 20) {
					const batch = await Promise.all(Array.from({ length: 20 }, () =>
						attemptUpgrade(WORKER_A, { localAddress, hold: true })
					))
					for (const item of batch) {
						if (item.socket) held.push(item.socket)
						expect(item.status).toBe(101)
						expect(item.socket).toBeTruthy()
					}
				}
			}
			expect(held).toHaveLength(target)

			// Socket #2,001 from a fresh address with zero rate-limit usage gets 503.
			const freshAddr = '127.0.0.40'
			const overLimit = await attemptUpgrade(WORKER_A, { localAddress: freshAddr })
			expect(overLimit.status).toBe(503)

			// Worker B tracks its own per-worker connection ceiling independently.
			const onWorkerB = await attemptUpgrade(WORKER_B, { localAddress: freshAddr })
			expect(onWorkerB.status).toBe(101)

			// Closing one held socket frees exactly one permit on worker A.
			const released = held.pop()
			await new Promise((resolve) => {
				released.once('close', resolve)
				released.close()
			})

			let replacement = null
			await expect.poll(async () => {
				const attempt = await attemptUpgrade(WORKER_A, { localAddress: freshAddr, hold: true })
				if (attempt.socket) replacement = attempt.socket
				return attempt.status
			}, { timeout: 10_000, intervals: [50, 100, 250] }).toBe(101)
			held.push(replacement)

			// Back at 2,000 live sockets: the next upgrade is refused with 503 again.
			const fullAgain = await attemptUpgrade(WORKER_A, { localAddress: '127.0.0.41' })
			expect(fullAgain.status).toBe(503)
		} finally {
			await closeAll(held)
		}
	})
})
