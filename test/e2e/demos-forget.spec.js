import { test, expect } from '@playwright/test'
import {
	auditTraces,
	displayedIdentity,
	expectSessionEnded,
	forget,
	leaveTraces,
	openForget
} from './forget-helpers.js'
import { confirmAndClick, expectTouchTarget, openTouchPage, waitForWS } from './helpers.js'

test.describe.configure({ mode: 'serial' })

test.describe('/demos/forget', () => {
	test('renders all three ordered steps, identity context, controls, disclosure, and source link', async ({ page }) => {
		await openForget(page)
		await expect(page.getByRole('heading', { name: 'Right to erasure:' })).toBeVisible()
		for (const [section, heading, control] of [
			['fg-traces-section', '1. Leave traces', 'fg-leave-traces'],
			['fg-audit-section', '2. Audit (app-side)', 'fg-audit'],
			['fg-forget-section', '3. Forget me', 'fg-forget']
		]) {
			await expect(page.getByTestId(section).getByRole('heading', { name: heading })).toBeVisible()
			await expect(page.getByTestId(control)).toBeVisible()
			await expect(page.getByTestId(control)).toBeEnabled()
		}
		expect(await displayedIdentity(page)).toMatch(/You are .+ \([0-9a-f]{8}\) - the identity that gets erased below\./i)
		await expect(page.getByText('erases you', { exact: false })).toBeVisible()
		await expect(page.getByRole('link', { name: 'forget.js' })).toHaveAttribute('href', /src\/live\/demos\/forget\.js$/)
	})

	test('repeated writes add three traces each, while the idempotent draft result is reused', async ({ page }) => {
		await openForget(page)
		const first = await leaveTraces(page)
		expect(first.added).toBe(3)
		expect(first.total).toBe(3)
		await new Promise((resolve) => setTimeout(resolve, 1_100))
		const second = await leaveTraces(page)
		expect(second.added).toBe(3)
		expect(second.total).toBe(6)
		expect(second.draft).toBe(first.draft)
		await auditTraces(page, 6)
		await forget(page, 6)
	})

	test('forget erases the app data, ends the session and drops the cookie', async ({ page, context }) => {
		await openForget(page)
		const identity = await displayedIdentity(page)
		await leaveTraces(page)
		await auditTraces(page, 3)
		const result = await forget(page, 3)

		expect(result.counts.appDemoLog).toBe(3)
		expect(result.rowsAffected).toBeGreaterThanOrEqual(3)
		await expect(page.getByTestId('fg-traces-result')).toHaveCount(0)
		await expectSessionEnded(page, 'Your session ended. Erasure finished for this identity.')
		await expect(page.getByTestId('fg-session-ended')).toHaveAttribute('data-cookie-expired', 'true')
		expect((await context.cookies()).filter((cookie) => cookie.name === 'identity')).toEqual([])

		// Reloading starts a new visitor with nothing of the old one.
		await page.getByTestId('fg-reload').click()
		await waitForWS(page)
		await expect(page.getByTestId('fg-session-ended')).toHaveCount(0)
		expect(await displayedIdentity(page)).not.toBe(identity)
		await auditTraces(page, 0)
		const fresh = await leaveTraces(page)
		expect(fresh.total).toBe(3)
	})

	test('a second tab of the erased identity is disconnected and says so', async ({ page, context }) => {
		await openForget(page)
		const other = await context.newPage()
		try {
			await openForget(other)
			expect(await displayedIdentity(other)).toBe(await displayedIdentity(page))
			const traces = await leaveTraces(other)
			expect(traces.total).toBe(3)
			await auditTraces(page, 3)

			await forget(page, 3)
			await expectSessionEnded(other, 'This identity was erased in another tab')
		} finally {
			await other.close()
		}
	})

	test('primary controls meet the 44px floor on a coarse-pointer rung', async ({ browser }) => {
		const { context, page } = await openTouchPage(browser)
		try {
			await openForget(page)
			// Measure only; Forget me is behind a confirm dialog and must not be clicked here.
			await expectTouchTarget(page.getByTestId('fg-leave-traces'))
			await expectTouchTarget(page.getByTestId('fg-audit'))
			await expectTouchTarget(page.getByTestId('fg-forget'))
		} finally {
			await context.close()
		}
	})
})

test('a completed erasure reports an unconfirmed browser cookie cleanup', async ({ page }) => {
	await openForget(page)
	await page.route('**/demos/forget/session', route => route.fulfill({ status: 503, body: 'temporarily unavailable' }))
	await forget(page, 0)
	await expect(page.getByTestId('fg-cookie-unconfirmed')).toBeVisible()
	await expect(page.getByTestId('fg-session-ended')).toHaveAttribute('data-cookie-expired', 'false')
})

test('a cookie-less browser can erase its confirmed socket identity when its rendered layout came from a different visitor', async ({ page, context, playwright }) => {
	const http = await playwright.request.newContext()
	try {
		// Browser accepts the usual page HTML without accepting an identity
		// cookie. Its live connection then owns a distinct anonymous visitor.
		await page.route('**/demos/forget', async route => {
			const rendered = await http.get(route.request().url())
			const headers = rendered.headers()
			delete headers['set-cookie']
			await route.fulfill({ response: rendered, headers })
		})
		await openForget(page)
		await expect(page.getByTestId('fg-forget')).toBeEnabled()
		expect((await context.cookies()).some(cookie => cookie.name === 'identity')).toBe(false)
		await forget(page, 0)
		await expect(page.getByTestId('fg-forget-ok')).toHaveText('true')
	} finally { await http.dispose() }
})

test('an incomplete request keeps the original subject when the browser reconnects as a replacement visitor', async ({ page, context, playwright, baseURL }) => {
	const calls = []
	const connections = []
	await page.routeWebSocket(/\/ws(\?|$)/, socket => {
		const server = socket.connectToServer()
		connections.push(socket)
		socket.onMessage(raw => {
			let frame
			try { frame = JSON.parse(String(raw)) } catch { /* forward other frames */ }
			if (frame?.rpc === 'demos/forget/forgetMe') {
				calls.push(frame.args[0])
				if (calls.length === 1) {
					socket.send(JSON.stringify({ topic: '__rpc', event: frame.id, data: { ok: false, code: 'FORGET_INCOMPLETE', error: 'Confirmation unavailable' } }))
					return
				}
			}
			server.send(raw)
		})
	})
	await openForget(page)
	const initial = await displayedIdentity(page)
	await confirmAndClick(page.getByTestId('fg-forget'))
	await expect(page.getByTestId('fg-error')).toContainText('FORGET_INCOMPLETE')
	const next = await playwright.request.newContext()
	try {
		await next.get(new URL('/__data.json', baseURL).href)
		const cookies = (await next.storageState()).cookies.filter(cookie => cookie.name === 'identity')
		expect(cookies).toHaveLength(1)
		await context.addCookies(cookies)
		connections[0].close({ code: 1001, reason: 'Reconnect fixture' })
		await expect.poll(() => connections.length).toBeGreaterThan(1)
		await waitForWS(page)
		expect(await displayedIdentity(page)).toBe(initial)
		await confirmAndClick(page.getByTestId('fg-forget'))
		await expect(page.getByTestId('fg-error')).toContainText('IDENTITY_CHANGED')
		await expect(page.getByTestId('fg-forget')).toBeDisabled()
		expect(calls).toHaveLength(2)
		expect(calls[1]).toBe(calls[0])
		// The second request used the real storage-backed socket and left the new session live.
		const state = await page.request.delete('/demos/forget/session', { headers: { Origin: new URL(baseURL).origin } })
		expect(state.status()).toBe(409)
	} finally { await next.dispose() }
})
