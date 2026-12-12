import { test, expect } from '@playwright/test'
import pg from 'pg'
import { confirmAndClick, waitForWS } from './helpers.js'
import { forget, openForget } from './forget-helpers.js'

function loopbackDatabaseUrl() {
	if (process.env.LOCAL_E2E !== '1' || !process.env.DATABASE_URL) return null
	const parsed = new URL(process.env.DATABASE_URL)
	return ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) ? process.env.DATABASE_URL : null
}

test.describe.configure({ mode: 'serial' })

const STAT_IDS = ['pending', 'running', 'committed', 'failed', 'total']

async function expectStats(page, expected) {
	for (const id of STAT_IDS) {
		if (id in expected) {
			await expect(page.getByTestId(`stat-${id}`)).toHaveText(String(expected[id]))
		}
	}
}

async function clearJobs(page) {
	await confirmAndClick(page.getByTestId('jobs-clear-button'))
	await expect(page.getByTestId('jobs-list-empty')).toBeVisible({ timeout: 5_000 })
	await expectStats(page, { pending: 0, running: 0, committed: 0, failed: 0, total: 0 })
}

async function gotoFreshJobs(page) {
	await page.goto('/demos/jobs')
	await waitForWS(page)
	const unavailable = page.getByTestId('jobs-unavailable')
	if (await unavailable.isVisible().catch(() => false)) {
		test.skip(true, 'DATABASE_URL not configured; /demos/jobs requires Postgres')
	}
	await expect(page.getByTestId('jobs-enqueue-form')).toBeVisible()
	await clearJobs(page)
}

async function setDuration(page, seconds) {
	const slider = page.getByTestId('jobs-duration-input')
	await slider.fill(String(seconds))
	await slider.dispatchEvent('change')
	await expect(page.getByText(`Duration (${Number(seconds).toFixed(1)}s)`, { exact: true })).toBeVisible()
}

async function enqueue(page, { duration = 0.4, mode = 'succeed' } = {}) {
	await setDuration(page, duration)
	await page.getByTestId('jobs-mode-input').selectOption(mode)
	await page.getByTestId('jobs-enqueue-button').click()
	const row = page.getByTestId('jobs-row').first()
	await expect(row).toBeVisible({ timeout: 8_000 })
	await expect(row).toContainText(`${Number(duration).toFixed(1)}s / ${mode}`)
	return row
}

test.describe('/demos/jobs', () => {
	test('a lost enqueue acknowledgment is recovered after reload from its durable receipt', async ({ page }) => {
		let lostReceipt
		await page.routeWebSocket(/\/ws(\?|$)/, socket => {
			const server = socket.connectToServer()
			server.onMessage(frame => {
				const text = String(frame)
				if (!lostReceipt && text.includes('"dedupExpiresAt"') && text.includes('"taskId"')) {
					const id = text.match(/"taskId"\s*:\s*"([^"]+)"/)?.[1]
					if (id) { lostReceipt = id; return }
				}
				socket.send(frame)
			})
		})
		await gotoFreshJobs(page)
		await setDuration(page, 0.4)
		await page.getByTestId('jobs-enqueue-button').click()
		await expect.poll(() => Boolean(lostReceipt)).toBe(true)
		await page.reload()
		await waitForWS(page)
		await expect(page.getByTestId('jobs-check-receipt')).toBeVisible()
		await expect(page.getByTestId('jobs-enqueue-button')).toHaveText('Retry same submission')
		await expectStats(page, { total: 1 })
		await clearJobs(page)
		await page.getByTestId('jobs-check-receipt').click()
		await expect(page.getByTestId('jobs-receipt')).toContainText(lostReceipt)
		await expectStats(page, { total: 0 })
		await page.reload()
		await expect(page.getByTestId('jobs-receipt')).toContainText(lostReceipt)
	})

	test('Forget removes the submitted job and its durable receipt through the live app', async ({ page }) => {
		await gotoFreshJobs(page)
		await enqueue(page)
		const receiptLine = page.getByTestId('jobs-receipt')
		await expect(receiptLine).toBeVisible()
		const taskId = (await receiptLine.textContent())?.match(/Receipt for job ([0-9a-f-]{36})/)?.[1]
		expect(taskId, 'receipt line must name the created taskId').toBeTruthy()
		await expectStats(page, { total: 1 })

		const dbUrl = loopbackDatabaseUrl()
		if (!dbUrl) throw new Error('Jobs erasure verification requires a loopback PostgreSQL URL.')
		const pool = new pg.Pool({ connectionString: dbUrl })
		try {
			expect(Number((await pool.query('SELECT count(*) AS n FROM demos_jobs_tasks WHERE svti_tasks_id = $1', [taskId])).rows[0].n)).toBe(1)
			expect(Number((await pool.query('SELECT count(*) AS n FROM demos_jobs_tasks_receipts WHERE svti_tasks_id = $1', [taskId])).rows[0].n)).toBe(1)
			await openForget(page)
			const result = await forget(page, 0)
			expect(result.counts.durable).toBeGreaterThanOrEqual(2)
			expect(Number((await pool.query('SELECT count(*) AS n FROM demos_jobs_tasks WHERE svti_tasks_id = $1', [taskId])).rows[0].n)).toBe(0)
			expect(Number((await pool.query('SELECT count(*) AS n FROM demos_jobs_tasks_receipts WHERE svti_tasks_id = $1', [taskId])).rows[0].n)).toBe(0)
		} finally {
			await pool.end()
		}

		await page.goto('/demos/jobs')
		await waitForWS(page)
		await expect(page.getByTestId('jobs-list-empty')).toBeVisible()
		await expect(page.getByTestId('jobs-receipt')).toHaveCount(0)
	})

	test('an expired unconfirmed submission reports expiry on check and lets the visitor start a new submission', async ({ page }) => {
		let blockedEnqueue = false
		await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
			const server = ws.connectToServer()
			ws.onMessage((frame) => {
				const text = String(frame)
				if (!blockedEnqueue && text.includes('demos/jobs/enqueueJob')) {
					blockedEnqueue = true
					// Drop the outbound enqueue so no receipt exists, then close the socket so the call rejects as unconfirmed.
					ws.close()
					return
				}
				server.send(frame)
			})
			server.onMessage((frame) => {
				const text = String(frame)
				if (text.includes('"receiptLifetimeMs"')) {
					ws.send(text.replace(/"receiptLifetimeMs"\s*:\s*\d+/, '"receiptLifetimeMs":120'))
					return
				}
				ws.send(frame)
			})
		})
		await gotoFreshJobs(page)
		await setDuration(page, 0.4)
		await page.getByTestId('jobs-enqueue-button').click()
		await expect(page.getByTestId('jobs-error')).toContainText('Submission unconfirmed', { timeout: 15_000 })
		await expect(page.getByTestId('jobs-check-receipt')).toBeVisible()

		// Let the shortened receipt window expire, then exercise both the retry-click and check-receipt expired paths.
		await page.waitForTimeout(250)
		await page.getByTestId('jobs-enqueue-button').click()
		await expect(page.getByTestId('jobs-error')).toHaveText('The retry window has ended. Check for a receipt before starting another job.')
		await expect(page.getByTestId('jobs-enqueue-button')).toBeDisabled()
		await page.getByTestId('jobs-check-receipt').click()
		await expect(page.getByTestId('jobs-error')).toHaveText('The receipt window has ended. The earlier job may have run.')
		await expect(page.getByTestId('jobs-enqueue-button')).toBeDisabled()
		const startNew = page.getByTestId('jobs-start-new')
		await expect(startNew).toBeVisible()
		await startNew.click()
		await expect(startNew).toHaveCount(0)
		await expect(page.getByTestId('jobs-enqueue-button')).toBeEnabled()
		await expect(page.getByTestId('jobs-enqueue-button')).toHaveText('Enqueue')
		const row = await enqueue(page)
		await expect(row).toHaveAttribute('data-status', 'committed', { timeout: 10_000 })
	})

	test('reconnecting refreshes receiptScope after an initial older-replica answer without reloading', async ({ page }) => {
		let strippedOnce = false
		let firstSocket = null
		await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
			if (!firstSocket) firstSocket = ws
			const server = ws.connectToServer()
			ws.onMessage((frame) => server.send(frame))
			server.onMessage((frame) => {
				const text = String(frame)
				if (!strippedOnce && text.includes('"receiptScope"')) {
					const parsed = JSON.parse(text)
					if (parsed?.data?.data && 'receiptScope' in parsed.data.data) {
						strippedOnce = true
						delete parsed.data.data.receiptScope
						ws.send(JSON.stringify(parsed))
						return
					}
				}
				ws.send(frame)
			})
		})
		await page.goto('/demos/jobs')
		await waitForWS(page)
		if (await page.getByTestId('jobs-unavailable').isVisible().catch(() => false)) {
			test.skip(true, 'DATABASE_URL not configured; /demos/jobs requires Postgres')
		}
		await expect.poll(() => strippedOnce).toBe(true)
		await expect(page.getByTestId('jobs-enqueue-button')).toBeDisabled()

		// Close the first socket so the client reconnects to a replica that returns receiptScope.
		firstSocket.close()
		await expect(page.getByTestId('jobs-enqueue-button')).toBeEnabled({ timeout: 10_000 })
		await clearJobs(page)
		const row = await enqueue(page)
		await expect(row).toHaveAttribute('data-status', 'committed', { timeout: 10_000 })
	})

	test('renders exact empty stats, slider bounds, all modes, fence state, and controls', async ({ page }) => {
		await gotoFreshJobs(page)
		await expect(page.getByRole('heading', { level: 1 })).toHaveText('Jobs: durable task runner with fence + retry + force-takeover')
		await expect(page.getByTestId('jobs-stats-strip')).toBeVisible()
		await expect(page.getByTestId('jobs-list')).toBeVisible()
		await expect(page.getByTestId('jobs-list-empty')).toContainText('No tasks yet. Enqueue one above - try a 10s duration')

		const slider = page.getByTestId('jobs-duration-input')
		await expect(slider).toHaveAttribute('min', '0.4')
		await expect(slider).toHaveAttribute('max', '15')
		await expect(slider).toHaveAttribute('step', '0.1')
		await setDuration(page, 15)
		await setDuration(page, 0.4)

		const mode = page.getByTestId('jobs-mode-input')
		expect(await mode.locator('option').allTextContents()).toEqual(['succeed', 'fail-once', 'fail-always'])
		await expect(page.getByTestId('jobs-enqueue-button')).toBeEnabled()
		await expect(page.getByTestId('jobs-clear-button')).toBeEnabled()
		await expect(page.getByTestId('fence-status')).toHaveText('enabled')
	})

	test('succeed commits on attempt 1 with exact list and stats accounting', async ({ page }) => {
		await gotoFreshJobs(page)
		const row = await enqueue(page)
		await expect(row).toHaveAttribute('data-status', 'committed', { timeout: 10_000 })
		await expect(row.getByTestId('jobs-row-status')).toHaveText('committed')
		await expect(row.getByTestId('jobs-row-result')).toHaveText(/ok in \d+ms \(attempt 1\)/)
		await expect(page.getByTestId('jobs-row')).toHaveCount(1)
		await expectStats(page, { pending: 0, running: 0, committed: 1, failed: 0, total: 1 })
	})

	test('fail-once retries exactly once and commits on attempt 2', async ({ page }) => {
		await gotoFreshJobs(page)
		const row = await enqueue(page, { mode: 'fail-once' })
		await expect(row).toHaveAttribute('data-status', 'committed', { timeout: 14_000 })
		await expect(row.getByTestId('jobs-row-result')).toHaveText(/ok in \d+ms \(attempt 2\)/)
		await expectStats(page, { committed: 1, failed: 0, total: 1 })
	})

	test('fail-always exhausts all three attempts and exposes the terminal error', async ({ page }) => {
		const frames = []
		page.on('websocket', (ws) => ws.on('framereceived', (frame) => frames.push(String(frame.payload))))
		await gotoFreshJobs(page)
		const row = await enqueue(page, { mode: 'fail-always' })
		await expect(row).toHaveAttribute('data-status', 'failed', { timeout: 16_000 })
		await expect(row.getByTestId('jobs-row-status')).toHaveText('failed')
		await expect(row).toContainText('attempt 3')
		await expect(row.getByTestId('jobs-row-error')).toContainText('intentional always-fail')
		await expectStats(page, { pending: 0, running: 0, committed: 0, failed: 1, total: 1 })

		// The list is a public stream: the failed row reaches every visitor
		// with its message, and without the stored stack.
		const failedRows = frames.filter((payload) => payload.includes('intentional always-fail'))
		expect(failedRows.length).toBeGreaterThan(0)
		for (const payload of failedRows) {
			expect(payload).not.toContain('stack')
			expect(payload).not.toContain('node_modules')
		}
	})

	test('force takeover aborts a running fence and commits a later attempt', async ({ page }) => {
		await gotoFreshJobs(page)
		const row = await enqueue(page, { duration: 4 })
		await expect(row).toHaveAttribute('data-status', 'running', { timeout: 8_000 })
		await expect(row.getByTestId('jobs-row-takeover')).toBeVisible()
		await row.getByTestId('jobs-row-takeover').click()
		await expect(row).toHaveAttribute('data-status', 'committed', { timeout: 20_000 })
		await expect(row.getByTestId('jobs-row-result')).toHaveText(/ok in \d+ms \(attempt [2-9]\)/)
		await expectStats(page, { committed: 1, total: 1 })
	})

	test('clear removes a running row, resets every stat, and it does not reappear', async ({ page }) => {
		await gotoFreshJobs(page)
		const row = await enqueue(page, { duration: 4 })
		await expect(row).toHaveAttribute('data-status', 'running', { timeout: 8_000 })
		await clearJobs(page)
		await page.waitForTimeout(2_500)
		await expect(page.getByTestId('jobs-list-empty')).toBeVisible()
		await expectStats(page, { pending: 0, running: 0, committed: 0, failed: 0, total: 0 })
	})

	test('two tabs converge on enqueue, completion, stats, and a remote clear', async ({ browser }) => {
		const context = await browser.newContext()
		const a = await context.newPage()
		const b = await context.newPage()
		try {
			await gotoFreshJobs(a)
			await b.goto('/demos/jobs')
			await waitForWS(b)
			await expect(b.getByTestId('jobs-list-empty')).toBeVisible()
			const rowA = await enqueue(a)
			const rowB = b.getByTestId('jobs-row').first()
			await expect(rowA).toHaveAttribute('data-status', 'committed', { timeout: 10_000 })
			await expect(rowB).toHaveAttribute('data-status', 'committed', { timeout: 10_000 })
			await expectStats(a, { committed: 1, total: 1 })
			await expectStats(b, { committed: 1, total: 1 })
			await clearJobs(b)
			const alias = (await b.getByTestId('visitor-name').textContent()).trim()
			await expect(a.getByTestId('reset-notice')).toHaveText('Jobs cleared by ' + alias + '.')
			await expect(a.getByTestId('jobs-list-empty')).toBeVisible({ timeout: 5_000 })
			await expectStats(a, { total: 0 })
		} finally {
			await context.close()
		}
	})

	test('liveness stays honest before any stats snapshot arrives', async ({ page }) => {
		// Let the socket connect and the page subscribe for real, but drop every
		// stats snapshot on the way back. The store still emits its initial
		// undefined synchronously at subscribe time - the moment the defect
		// stamped as a live tick - while no actual snapshot ever lands, so the
		// readout must keep saying it is waiting.
		await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
			const server = ws.connectToServer()
			ws.onMessage((message) => server.send(message))
			server.onMessage((message) => {
				if (String(message).includes('demos:jobs:stats')) return
				ws.send(message)
			})
		})
		await page.goto('/demos/jobs')
		await waitForWS(page)
		const tick = page.getByTestId('jobs-last-tick')
		await expect(tick).toBeVisible()
		// Well past several 1Hz ticks, so a stamp would certainly have appeared.
		await page.waitForTimeout(2_500)
		await expect(tick).toHaveText('Waiting for task statistics...')
		await expect(page.getByTestId('stat-total')).toHaveText('-')
		await expect(tick).not.toContainText('last tick')
	})

	test('a failed Clear all reports next to the list, not in the enqueue form', async ({ page }) => {
		await gotoFreshJobs(page)

		// Drop the socket the moment the clear RPC goes out, so the in-flight
		// call rejects for real rather than being simulated.
		await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
			const server = ws.connectToServer()
			ws.onMessage((message) => {
				if (String(message).includes('clear')) {
					ws.close()
					return
				}
				server.send(message)
			})
			server.onMessage((message) => ws.send(message))
		})
		await page.reload()
		await waitForWS(page)
		await expect(page.getByTestId('jobs-enqueue-form')).toBeVisible()

		await confirmAndClick(page.getByTestId('jobs-clear-button'))

		const clearError = page.getByTestId('jobs-clear-error')
		await expect(clearError).toBeVisible({ timeout: 15_000 })
		await expect(clearError).not.toHaveText('')
		// The enqueue form's own error slot must stay empty: routing a clear
		// failure there was the defect.
		await expect(page.getByTestId('jobs-error')).toHaveCount(0)
		// And the message belongs to the list card that owns the control.
		await expect(page.getByTestId('jobs-list').getByTestId('jobs-clear-error')).toBeVisible()
	})

	test('a stopped job runner shows the server\'s reason, not the Postgres placeholder', async ({ page }) => {
		// The e2e database always matches, so the page-load probe's answer is
		// played back as a server with a differing job table would send it.
		const reason = 'Jobs are unavailable: the demos_jobs_tasks table does not match what this release\'s task runner expects.'
		await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
			const server = ws.connectToServer()
			ws.onMessage((frame) => {
				let request
				try { request = JSON.parse(String(frame)) } catch { request = null }
				const entries = Array.isArray(request?.batch) ? request.batch : request?.rpc ? [request] : []
				const probe = entries.find((entry) => entry.rpc === 'demos/jobs/myJobsState')
				if (!probe) return server.send(frame)
				ws.send(JSON.stringify({ topic: '__rpc', event: probe.id, data: { ok: true, data: {
					available: false, unavailable: { reason: 'schema', message: reason },
					fenceEnabled: false, modes: ['succeed', 'fail-once', 'fail-always'], listLimit: 30
				} } }))
				const rest = entries.filter((entry) => entry !== probe)
				if (rest.length > 0) server.send(JSON.stringify(Array.isArray(request.batch) ? { ...request, batch: rest } : rest[0]))
			})
			server.onMessage((frame) => ws.send(frame))
		})
		await page.goto('/demos/jobs')
		await waitForWS(page)
		await expect(page.getByTestId('jobs-stopped-reason')).toHaveText(reason)
		await expect(page.getByTestId('jobs-unavailable')).toHaveCount(0)
		await expect(page.getByTestId('jobs-enqueue-form')).toHaveCount(0)
	})
})
