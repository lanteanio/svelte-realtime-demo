import { test, expect } from '@playwright/test'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { confirmAndClick, waitForWS } from './helpers.js'
import { setSessionTenant } from './tenants-helpers.js'

const INSTANCE_A = assertSafeE2ETarget(process.env.BASE_URL || 'http://localhost:3091').href.replace(/\/$/, '')
const INSTANCE_B = assertSafeE2ETarget(process.env.INSTANCE_B || 'http://localhost:3092').href.replace(/\/$/, '')

test.skip(!process.env.INSTANCE_B, 'pressure cluster coverage requires two explicit replica targets')
test.describe.configure({ mode: 'serial' })

async function openAt(page, origin) {
	await page.goto(`${origin}/demos/pressure`)
	await waitForWS(page)
	await expect(page.getByTestId('reason')).not.toHaveText('...', { timeout: 10_000 })
}

async function clear(page) {
	// The clear control is honestly disabled when the log is already empty, so
	// clicking it unconditionally waits out the timeout on a control that can
	// never become actionable. Each tier starts on a flushed keyspace, which is
	// exactly the empty case. Assert the empty state either way, so skipping the
	// click still has to prove the precondition rather than assume it.
	if (await page.getByTestId('shed-row').count() > 0) {
		await confirmAndClick(page.getByTestId('clear-shed'))
	}
	await expect(page.getByTestId('shed-log')).toContainText('No shed decisions yet')
	await expect(page.getByTestId('shed-row')).toHaveCount(0)
}

test.describe('cluster: /demos/pressure', () => {
	test('a shed decision created on replica A is visible on B and a Clear on B removes it from A', async ({ browser }) => {
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await Promise.all([openAt(a, INSTANCE_A), openAt(b, INSTANCE_B)])
			await clear(a)
			await a.getByTestId('simulate-shed').click()
			for (const page of [a, b]) {
				await expect(page.getByTestId('shed-row')).toHaveCount(1)
				await expect(page.getByTestId('shed-row').first()).toContainText('simulateShed')
				await expect(page.getByTestId('shed-row').first()).toContainText('PUBLISH_RATE')
				await expect(page.getByTestId('shed-row').first()).toContainText('simulated')
			}
			await clear(b)
			await expect(a.getByTestId('shed-row')).toHaveCount(0)
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})

	test('simultaneous replica decisions preserve both Redis rows and publish both everywhere', async ({ browser }) => {
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await Promise.all([openAt(a, INSTANCE_A), openAt(b, INSTANCE_B)])
			await clear(a)
			await Promise.all([
				a.getByTestId('simulate-shed').click(),
				b.getByTestId('simulate-shed').click()
			])
			for (const page of [a, b]) {
				await expect(page.getByTestId('shed-row')).toHaveCount(2)
				for (let i = 0; i < 2; i++) {
					await expect(page.getByTestId('shed-row').nth(i)).toContainText('simulateShed')
					await expect(page.getByTestId('shed-row').nth(i)).toContainText('simulated')
				}
			}
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})

	test('tenant sessions receive live pressure ticks and share shed events across replicas', async ({ browser }) => {
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await Promise.all([setSessionTenant(a, 'acme'), setSessionTenant(b, 'globex')])
			await Promise.all([openAt(a, INSTANCE_A), openAt(b, INSTANCE_B)])
			for (const page of [a, b]) {
				await expect.poll(
					() => page.getByTestId('sparkline').locator('.bg-primary').count(),
					{ timeout: 10_000 }
				).toBeGreaterThanOrEqual(3)
			}
			await clear(a)
			await a.getByTestId('simulate-shed').click()
			await expect(b.getByTestId('shed-row')).toHaveCount(1, { timeout: 10_000 })
			await clear(b)
			await expect(a.getByTestId('shed-row')).toHaveCount(0, { timeout: 10_000 })
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})
})
