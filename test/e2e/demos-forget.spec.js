import { test, expect } from '@playwright/test'
import {
	auditTraces,
	displayedIdentity,
	expectSessionEnded,
	forget,
	leaveTraces,
	openForget,
	personalErasureConfirmation
} from './forget-helpers.js'
import { confirmAndClick, dismissConfirmation, expectTouchTarget, openTouchPage, waitForWS } from './helpers.js'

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
		await expect(page.getByTestId('fg-consequence')).toContainText("revokes this identity's session")
		await expect(page.getByTestId('fg-consequence')).toContainText('all three scopes (no tenant, Acme and Globex)')
		await expect(page.getByTestId('fg-consequence')).toContainText('Other replicas can retain in-memory data.')
		await expect(page.getByTestId('fg-consequence')).toContainText('There is no background retry.')
		await expect(page.getByTestId('fg-erased-list')).toContainText('your trace log from step 1')
		await expect(page.getByTestId('fg-erased-list')).toContainText('your submitted jobs and durable submission receipts from /demos/jobs')
		await expect(page.getByTestId('fg-erased-list')).toContainText('what the framework stores about you')
		await expect(page.getByTestId('fg-erased-list')).toContainText('for connections with a session cookie, your board storage ownership stamps, your link to retained chat storage reservations, and your RPC rate-limit counter')
		const prompt = await dismissConfirmation(page.getByTestId('fg-forget'), undefined, personalErasureConfirmation)
		expect(prompt).toBe("End this connection, revoke any matching session and erase this identity's traces, listed account records, and framework state in every scope on this replica? Other replicas can retain in-memory data. This cannot be undone. See What stays, and for how long for retained data.")
		await expect(page.getByTestId('fg-session-ended')).toHaveCount(0)
		await expect(page.getByTestId('fg-forget')).toBeEnabled()
		await page.getByTestId('fg-kept').locator('summary').click()
		await expect(page.getByTestId('fg-kept')).toHaveAttribute('open', '')
		const keptItems = await page.getByTestId('fg-kept-row').locator('td:first-child').allTextContents()
		for (const expected of [
			'Chat messages',
			'Board notes',
			'Board note and activity updates',
			'Board storage network allowance',
			'Board and note creation idempotency cache on other replicas',
			'Auction lots and bids',
			'Flash-sale purchases',
			'Shared control editor labels',
			'Uploads'
		]) {
			expect(keptItems, `kept table should list ${expected}`).toContain(expected)
		}
		const activityRow = page.getByTestId('fg-kept-row').filter({ hasText: 'Board note and activity updates' })
		await expect(activityRow).toBeVisible()
		await expect(activityRow.locator('td').nth(2)).toContainText('up to 200 entries per board and scope in each replay buffer for 1 hour after the last event')
		const boardCacheRow = page.getByTestId('fg-kept-row').filter({ hasText: 'Board and note creation idempotency cache on other replicas' })
		await expect(boardCacheRow).toBeVisible()
		await expect(boardCacheRow.locator('td').nth(2)).toContainText('up to 60 seconds per replica')
		const networkAllowances = page.getByTestId('fg-kept-row').filter({ hasText: 'connections without a session cookie' })
		await expect(networkAllowances).toContainText('a keyed digest of the network address')
		await expect(networkAllowances).toContainText('the RPC counter follows its normal 10-second window')
		const chatAllowance = page.getByTestId('fg-kept-row').filter({ hasText: 'Shared chat network allowances' })
		await expect(chatAllowance).toContainText('room slots stay until their lease ends and bytes stay until the messages are removed')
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

		expect(result.confirmMessage).toContain('every scope')
		expect(result.confirmMessage).not.toContain('every shared surface')
		expect(result.counts.appDemoLog).toBe(3)
		expect(result.rowsAffected).toBeGreaterThanOrEqual(3)
		await expect(page.getByTestId('fg-traces-result')).toHaveCount(0)
		await expectSessionEnded(page, 'Your session ended. This replica confirmed its own changes and the shared storage updates.')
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
			await expectSessionEnded(other, 'Your session ended in another tab. Check that tab for the erasure result.')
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

test('losing the final reply leaves the initiating tab unable to confirm erasure', async ({ page }) => {
	let forgetId
	let lost = false
	await page.routeWebSocket(/\/ws(\?|$)/, socket => {
		const server = socket.connectToServer()
		socket.onMessage(raw => {
			let frame
			try { frame = JSON.parse(String(raw)) } catch { /* forward other frames */ }
			if (frame?.rpc === 'demos/forget/forgetMe') forgetId = frame.id
			server.send(raw)
		})
		server.onMessage(raw => {
			let frame
			try { frame = JSON.parse(String(raw)) } catch { /* forward other frames */ }
			if (forgetId && frame?.topic === '__rpc' && frame.event === forgetId) {
				lost = true
				return
			}
			socket.send(raw)
		})
	})
	await openForget(page)
	await confirmAndClick(page.getByTestId('fg-forget'), undefined, personalErasureConfirmation)
	await expect.poll(() => lost).toBe(true)
	await expectSessionEnded(page, 'Your session ended before this tab could confirm the erasure result.')
	await expect(page.getByTestId('fg-forget-result')).toHaveCount(0)
})

test('a completed erasure reports an unconfirmed browser cookie cleanup', async ({ page }) => {
	await openForget(page)
	await page.route('**/demos/forget/session', route => route.fulfill({ status: 503, body: 'temporarily unavailable' }))
	await forget(page, 0)
	await expect(page.getByTestId('fg-cookie-unconfirmed')).toBeVisible()
	await expect(page.getByTestId('fg-session-ended')).toHaveAttribute('data-cookie-expired', 'false')
})

test('a cookie-less browser can erase its confirmed socket identity when its rendered layout came from a different visitor', async ({ page, context }) => {
	// Let the browser receive the real SSR document and discard its cookie
	// before the application starts its first room connection.
	await page.route('**/_app/immutable/entry/*.js', async route => {
		await context.clearCookies({ name: 'identity' })
		await route.continue()
	})
	await openForget(page)
	await expect(page.getByTestId('fg-forget')).toBeEnabled()
	expect((await context.cookies()).some(cookie => cookie.name === 'identity')).toBe(false)
	expect((await leaveTraces(page)).total).toBe(3)
	await auditTraces(page, 3)
	await forget(page, 3)
	await expect(page.getByTestId('fg-forget-ok')).toHaveText('true')
	const result = page.getByTestId('fg-forget-result')
	await expect(result).not.toContainText(/board storage ownership stamps|chat storage budget association/i)
	await expect(result).toContainText('Shared network allowances follow their normal retention windows.')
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
	await confirmAndClick(page.getByTestId('fg-forget'), undefined, personalErasureConfirmation)
	await expect(page.getByTestId('fg-error')).toContainText('FORGET_INCOMPLETE')
	const next = await playwright.request.newContext()
	try {
		await next.get(new URL('/__data.json', baseURL).href)
		const cookies = (await next.storageState()).cookies.filter(cookie => cookie.name === 'identity')
		expect(cookies).toHaveLength(1)
		await context.addCookies(cookies)
		await page.getByTestId('fg-forget').click()
		await expect(page.getByRole('dialog')).toBeVisible()
		connections[0].close({ code: 1001, reason: 'Reconnect fixture' })
		await expect.poll(() => connections.length).toBeGreaterThan(1)
		await waitForWS(page)
		await expect(page.getByRole('dialog')).toBeHidden()
		expect(calls).toHaveLength(1)
		expect(await displayedIdentity(page)).toBe(initial)
		await confirmAndClick(page.getByTestId('fg-forget'), undefined, personalErasureConfirmation)
		await expect(page.getByTestId('fg-error')).toHaveText('IDENTITY_CHANGED: This connection now belongs to a different visitor, so the earlier erasure cannot be finished or confirmed here.')
		await expect(page.getByTestId('fg-forget')).toBeDisabled()
		await expect(page.getByTestId('fg-forget-section').getByTestId('fg-identity-reload')).toBeVisible()
		expect(calls).toHaveLength(2)
		expect(calls[1]).toBe(calls[0])
		// The second request used the real storage-backed socket and left the new session live.
		const state = await page.request.delete('/demos/forget/session', {
			headers: { Origin: new URL(baseURL).origin, Cookie: 'identity=' + cookies[0].value }
		})
		expect(state.status()).toBe(409)
	} finally { await next.dispose() }
})

test('a cookie-less tab that reconnects as another visitor refuses its steps and offers a reload', async ({ page, context }) => {
	const connections = []
	await page.routeWebSocket(/\/ws(\?|$)/, socket => {
		const server = socket.connectToServer()
		connections.push(socket)
		socket.onMessage(raw => server.send(raw))
	})
	// Every load drops the cookie before the first room connection, so each
	// socket gets its own connection-local identity.
	await page.route('**/_app/immutable/entry/*.js', async route => {
		await context.clearCookies({ name: 'identity' })
		await route.continue()
	})
	await openForget(page)
	const initial = await displayedIdentity(page)
	expect((await context.cookies()).some(cookie => cookie.name === 'identity')).toBe(false)
	connections[0].close({ code: 1001, reason: 'Reconnect fixture' })
	await expect.poll(() => connections.length).toBeGreaterThan(1)
	await waitForWS(page)
	expect(await displayedIdentity(page)).toBe(initial)

	await page.getByTestId('fg-leave-traces').click()
	await expect(page.getByTestId('fg-error-traces')).toHaveText('IDENTITY_CHANGED: This connection now belongs to a different visitor, so nothing was written.')
	const notice = page.getByTestId('fg-traces-section').getByTestId('fg-identity-changed')
	await expect(notice).toContainText('What remains of the earlier visitor is not linked to this connection')
	await expect(notice).toContainText('stay as listed under What stays')
	await expect(page.getByTestId('fg-traces-result')).toHaveCount(0)
	for (const control of ['fg-leave-traces', 'fg-audit', 'fg-forget']) await expect(page.getByTestId(control)).toBeDisabled()
	await expect(page.locator('header p').filter({ hasText: 'You are' })).toHaveCount(0)
	await expect(page.getByTestId('fg-identity-earlier')).toContainText('its connection now belongs to a different visitor')

	await notice.getByTestId('fg-identity-reload').click()
	await waitForWS(page)
	await expect(page.getByTestId('fg-identity-changed')).toHaveCount(0)
	expect(await displayedIdentity(page)).toMatch(/^You are .+ - the identity that gets erased below\.$/)
	expect(await displayedIdentity(page)).not.toBe(initial)
	await auditTraces(page, 0)
})
