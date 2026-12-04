import { test, expect } from '@playwright/test'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { waitForWS } from './helpers.js'
import { captureAttachedTopics, setSessionTenant } from './tenants-helpers.js'

// Cross-replica coverage for /demos/todos-rollback: the todos hash is a single
// cluster-shared Redis key, so a todo added (or removed) on replica A must
// reach a subscriber on replica B via the bus fan-out. Cluster tier only.

const INSTANCE_A = assertSafeE2ETarget(process.env.BASE_URL || 'http://localhost:3091').href.replace(/\/$/, '')
const INSTANCE_B = assertSafeE2ETarget(process.env.INSTANCE_B || 'http://localhost:3092').href.replace(/\/$/, '')

let seq = 0
const uniq = (label) => `${label}-${Date.now()}-${seq++}`

async function openAt(page, origin) {
	await page.goto(`${origin}/demos/todos-rollback`)
	await waitForWS(page)
	await expect(page.getByTestId('todos')).toHaveAttribute('data-hydrated', 'true')
}

test.describe('cluster: /demos/todos-rollback cross-replica', () => {
	test.skip(!process.env.INSTANCE_B, 'requires INSTANCE_B (two instances on shared Redis/Postgres)')

	test('todos are created, toggled and removed live across tenant and public connections', async ({ browser }) => {
		test.setTimeout(60_000)
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const publicContext = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const publicPage = await publicContext.newPage()
		try {
			await Promise.all([setSessionTenant(a, 'acme'), setSessionTenant(b, 'globex')])
			const topics = [a, b, publicPage].map(captureAttachedTopics)
			await Promise.all([openAt(a, INSTANCE_A), openAt(b, INSTANCE_B), openAt(publicPage, INSTANCE_B)])
			expect(topics[0]).toContain('@t/acme/demos:todos')
			expect(topics[1]).toContain('@t/globex/demos:todos')
			expect(topics[2]).toContain('demos:todos')

			const text = uniq('xrep')
			await a.getByTestId('todo-input').fill(text)
			await a.getByTestId('add-button').click()

			const aRow = a.getByTestId('todos').locator('li', { hasText: text })
			const bRow = b.getByTestId('todos').locator('li', { hasText: text })
			const publicRow = publicPage.getByTestId('todos').locator('li', { hasText: text })
			for (const row of [aRow, bRow, publicRow]) await expect(row).toHaveCount(1)
			await bRow.getByRole('checkbox').check()
			await expect(aRow.getByRole('checkbox')).toBeChecked()
			await expect(publicRow.getByRole('checkbox')).toBeChecked()

			// Remove on A; the 'deleted' event must clear it on B too.
			await aRow.locator('[data-testid^="todo-remove-"]').click()
			for (const row of [aRow, bRow, publicRow]) await expect(row).toHaveCount(0)
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close(), publicContext.close()])
		}
	})
})
