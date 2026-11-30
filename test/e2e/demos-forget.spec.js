import { test, expect } from '@playwright/test'
import {
	auditTraces,
	displayedIdentity,
	expectSessionEnded,
	forget,
	leaveTraces,
	openForget
} from './forget-helpers.js'
import { expectTouchTarget, openTouchPage, waitForWS } from './helpers.js'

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
		await expectSessionEnded(page, 'Your session ended before anything was erased')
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
