import { test, expect } from '@playwright/test'
import {
	dlqState,
	expectDlqConsistent,
	handlerKinds,
	integer,
	openOps,
	replicaId
} from './ops-helpers.js'

test.describe.configure({ mode: 'serial' })

test.describe('/demos/ops', () => {
	test('renders the complete counts-only dashboard with internally consistent metrics and no errors', async ({ page }) => {
		const errors = []
		page.on('console', (message) => {
			if (message.type() === 'error') errors.push(message.text())
		})
		page.on('pageerror', (error) => errors.push(error.message))
		await openOps(page)

		for (const id of [
			'ops-headline-card',
			'ops-handlers-card',
			'ops-machinery-card',
			'ops-pressure-card',
			'ops-dlq-card',
			'ops-admin-card'
		]) await expect(page.getByTestId(id)).toBeVisible()

		const headlineIds = ['ops-connections', 'ops-inflight', 'ops-topics-active', 'ops-topics-subscribers']
		for (const id of headlineIds) {
			await expect(page.getByTestId(id)).toHaveText(/^\d+$/)
			expect(await integer(page, id)).toBeGreaterThanOrEqual(0)
		}
		expect(await integer(page, 'ops-connections')).toBeGreaterThanOrEqual(1)

		const kinds = await handlerKinds(page)
		expect(Object.keys(kinds).length).toBeGreaterThan(0)
		expect(Object.values(kinds).reduce((sum, count) => sum + count, 0))
			.toBe(await integer(page, 'ops-handlers-total'))
		await expect(page.getByTestId('ops-handlers-modifiers')).toHaveText(
			/modifiers: deprecated \d+\s*\/\s*rate-limited \d+\s*\/\s*idempotent \d+\s*\/\s*volatile \d+/
		)

		for (const id of ['ops-push-users', 'ops-push-sessions', 'ops-watched-topics', 'ops-rate-buckets']) {
			await expect(page.getByTestId(id)).toHaveText(/^\d+$/)
		}
		await expect(page.getByTestId('ops-cron')).toHaveText(/^\d+ \(\d+\)$/)
		await expect(page.getByTestId('ops-reactive')).toHaveText(/^\d+ \/ \d+ \/ \d+$/)
		await expect(page.getByTestId('ops-wired')).toHaveText('yes / yes')

		// The posture readings are absent where the adapter reports no snapshot
		// at all, and withheld where it reports one whose sampler has not folded
		// (vite dev, permanently - the dev plugin runs no sampler). Against a
		// real server neither holds, so the branch is pinned to the environment
		// rather than to the page: otherwise a regression that stops rendering
		// the readings silently downgrades this test to a trivial arm and keeps
		// reporting green.
		const pressureCard = await page.getByTestId('ops-pressure-reason').count()
		if (process.env.LOCAL_E2E === '1' || process.env.CI) expect(pressureCard).toBeGreaterThan(0)
		if (pressureCard > 0) {
			// The healthy state names itself ("no pressure"); a real reason
			// only appears while pressure is active. "NONE" used to sit
			// beside "protection: normal" and read as "no protection".
			await expect(page.getByTestId('ops-pressure-reason')).toHaveText(/^(no pressure|MEMORY|PUBLISH_RATE|SUBSCRIBERS|under pressure)$/)
			await expect(page.getByTestId('ops-pressure-value')).toHaveAccessibleName('Current pressure')
			const pressure = Number(await page.getByTestId('ops-pressure-value').getAttribute('value'))
			expect(pressure).toBeGreaterThanOrEqual(0)
			expect(pressure).toBeLessThanOrEqual(1)
			await expect(page.getByTestId('ops-protection')).not.toHaveText('-')
			await expect(page.getByTestId('ops-publish-rate')).toHaveText(/^\d+$/)
			await expect(page.getByTestId('ops-publish-explanation')).toContainText('this replica')
			await expect(page.getByTestId('ops-publish-explanation')).toContainText('Even with no visitors')
			// A reading or an honest blank - never a fabricated zero. If the
			// adapter reports RSS at all it is a live process, so a plain 0
			// would itself be the bug this assertion exists to catch. The panel
			// does not single RSS out any more - it withholds every field until
			// the snapshot is dated - which is exactly why this stays: it catches
			// a placeholder reaching the page by some route other than the
			// undated snapshot, which is the only one the panel closes.
			const rss = (await page.getByTestId('ops-memory-mb').textContent())?.trim()
			expect(rss, 'RSS must be a real reading or an explicit no-reading dash').toMatch(/^(\d+|-)$/)
			if (rss !== '-') expect(Number(rss), 'a reported RSS cannot be 0 MB for a live process').toBeGreaterThan(0)
			// Freshness is measured on the worker that took the sample, so this
			// number is a duration and not the skew between two machines' clocks.
			// A browser-side subtraction would land wherever this host's clock
			// happens to sit relative to the server's, which on the deployed
			// cluster is an arbitrary offset in either direction - so the bound
			// below is what separates a real age from that.
			// Read the attribute as text before converting it. An age the server
			// never sent leaves the attribute off the element entirely, and
			// Number(null) is 0 - which would satisfy every bound below and turn
			// this whole check into a pin on nothing.
			const ageAttr = await page.getByTestId('ops-sample-age').getAttribute('data-sample-age-ms')
			expect(ageAttr, 'the pressure sample must carry a server-measured age').toMatch(/^-?\d+$/)
			const ageMs = Number(ageAttr)
			expect(ageMs, 'a sample cannot be newer than the clock that aged it').toBeGreaterThanOrEqual(0)
			expect(ageMs, 'a warm server folds its pressure sampler about once a second').toBeLessThan(5_000)
			await expect(page.getByTestId('ops-sample-age')).toContainText('sampled')
			// Units belong to the LABEL, never glued to the value. This card
			// rendered "0KB" while its siblings put the unit in the label
			// ("RSS MB", "publish/s"), which broke the scan rhythm on the last
			// of the four stats. Keeping every value the same shape is also
			// what lets the four hold one baseline in a narrow column, so this
			// is the same fix the baseline test below depends on.
			await expect(page.getByTestId('ops-pressure-card')).toContainText('max buffered KB')
			const postureValues = await page.getByTestId('ops-posture-stats').locator('dd')
				.evaluateAll((els) => els.map((e) => e.textContent.trim()))
			expect(postureValues.length).toBeGreaterThanOrEqual(2)
			for (const value of postureValues) {
				expect(value, 'a posture value must be a bare number or an explicit dash, never a value with its unit glued on')
					.toMatch(/^(\d+(\.\d+)?|-)$/)
			}
		} else {
			// No readings means one of two different things, and the panel must
			// say which: no snapshot on this platform at all, or a snapshot whose
			// sampler has not folded. Exactly one, never both and never neither -
			// a panel that renders no readings and explains nothing is the state
			// this card set out to remove.
			const missing = await page.getByTestId('ops-pressure-missing').count()
			const unsampled = await page.getByTestId('ops-pressure-unsampled').count()
			expect(missing + unsampled, 'a panel with no readings must name which state it is in').toBe(1)
			if (unsampled) await expect(page.getByTestId('ops-pressure-unsampled')).toContainText('Not sampled yet')
			else await expect(page.getByTestId('ops-pressure-missing')).toBeVisible()
		}

		await replicaId(page)
		await expect(page.getByTestId('ops-replica-note')).toContainText("one worker's local counts")
		await expectDlqConsistent(page)
		await expect(page.getByTestId('ops-curl')).toContainText('Authorization: Bearer $ADMIN_TOKEN')
		await expect(page.getByTestId('ops-curl')).toContainText('/__realtime/introspect')
		// The clipped one-liner is reachable without horizontal scrolling.
		await expect(page.getByTestId('ops-curl-copy')).toBeVisible()
		await expect(page.getByTestId('ops-curl-hint')).toContainText('scrolls sideways')
		// Machinery values keep their own column, so a narrow card can no
		// longer wrap a label's tail into the previous row's value.
		const machineryColumns = await page.getByTestId('ops-machinery-rows').locator('li').first()
			.evaluate((li) => getComputedStyle(li).gridTemplateColumns.split(' ').length)
		expect(machineryColumns).toBe(2)
		await expect(page.getByTestId('ops-error')).toHaveCount(0)
		expect(errors).toHaveLength(0)
	})

	test('the 3-second poll pauses while hidden and refreshes immediately when visible again', async ({ page }) => {
		await openOps(page)
		const refreshed = page.getByTestId('ops-refreshed-at')
		const initial = await refreshed.textContent()
		await expect.poll(() => refreshed.textContent(), { timeout: 5_000 }).not.toBe(initial)

		await page.evaluate(() => {
			window.__opsE2EVisibility = 'hidden'
			Object.defineProperty(document, 'visibilityState', {
				configurable: true,
				get: () => window.__opsE2EVisibility
			})
			document.dispatchEvent(new Event('visibilitychange'))
		})
		await page.waitForTimeout(300)
		const hiddenAt = await refreshed.textContent()
		await page.waitForTimeout(3_500)
		expect(await refreshed.textContent()).toBe(hiddenAt)

		await page.evaluate(() => {
			window.__opsE2EVisibility = 'visible'
			document.dispatchEvent(new Event('visibilitychange'))
		})
		await expect.poll(() => refreshed.textContent(), { timeout: 5_000 }).not.toBe(hiddenAt)
	})

	test('two tabs expose their answering replicas and local connection counts without treating variance as drift', async ({ page, context }) => {
		await openOps(page)
		const other = await context.newPage()
		try {
			await openOps(other)
			const [replicaA, replicaB] = await Promise.all([replicaId(page), replicaId(other)])
			for (const current of [page, other]) {
				expect(await integer(current, 'ops-connections')).toBeGreaterThanOrEqual(1)
				await expect(current.getByTestId('ops-replica-note')).toBeVisible()
			}
			if (replicaA === replicaB) {
				await expect.poll(() => integer(page, 'ops-connections'), { timeout: 5_000 }).toBeGreaterThanOrEqual(2)
				await expect.poll(() => integer(other, 'ops-connections'), { timeout: 5_000 }).toBeGreaterThanOrEqual(2)
			}
		} finally {
			await other.close()
		}
	})

	// The admin plane's single actionable artifact needs 554px and was clipped
	// mid-token below ~900px, with no scrollbar, fade or control signalling
	// that the rest existed. A Copy button answers that only if it copies:
	// asserting the button is VISIBLE, which is all the suite did before,
	// would survive a control wired to nothing at all.
	test('the admin one-liner is actually copyable, not merely offered', async ({ page, context, browserName }) => {
		if (browserName === 'chromium') {
			await context.grantPermissions(['clipboard-read', 'clipboard-write'])
		} else {
			// clipboard-read / clipboard-write permission names exist only in
			// Chromium. Wrap the browser's own navigator.clipboard.writeText
			// without fabricating a missing clipboard or swallowing rejections.
			await page.addInitScript(() => {
				window.__copiedText = null
				const clipboard = navigator.clipboard
				if (!clipboard || typeof clipboard.writeText !== 'function') return
				const original = clipboard.writeText.bind(clipboard)
				Object.defineProperty(clipboard, 'writeText', {
					configurable: true,
					value: async (text) => {
						const result = await original(text)
						window.__copiedText = String(text)
						return result
					}
				})
			})
		}
		await openOps(page)

		await page.getByTestId('ops-curl-copy').click()
		// The label flip is the visible acknowledgement...
		await expect(page.getByTestId('ops-curl-copy')).toHaveText('Copied')

		// ...and this is the part the old pin never checked. What lands on the
		// clipboard must be exactly what the card displays, or the control
		// hands over a command the page never showed.
		const clipboard = browserName === 'chromium'
			? await page.evaluate(() => navigator.clipboard.readText())
			: await page.evaluate(() => window.__copiedText ?? '')
		const shown = (await page.getByTestId('ops-curl').textContent())?.trim()
		expect(clipboard.trim()).toBe(shown)
		expect(clipboard).toContain('Authorization: Bearer $ADMIN_TOKEN')
		expect(clipboard).toContain('/__realtime/introspect')
	})

	// The four posture stats stepped to 4 columns at a 640px VIEWPORT, but the
	// sidebar takes 208px there, so each column was about 100px: "max buffered"
	// wrapped and its value dropped a baseline below the other three, turning
	// one scannable row into two ragged ones. The step is keyed to the card's
	// own width now, so this asserts the behaviour at the exact rung reported.
	test('the admission posture stats hold their baselines where the sidebar squeezes the card', async ({ browser }) => {
		const context = await browser.newContext({ viewport: { width: 640, height: 900 } })
		const page = await context.newPage()
		try {
			await openOps(page)
			const stats = page.getByTestId('ops-posture-stats')
			await expect(stats).toBeVisible()

			// Keyed to the CONTAINER: at a 640 viewport the card sits far under
			// the @2xl rung, so the 4-column step must not engage here. That is
			// precisely the difference the fix turned on, because the old
			// viewport-keyed rung fired at exactly this width.
			const columns = await stats.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length)
			expect(columns, 'the 4-column step must be keyed to the card width, not the viewport').toBe(2)

			// With N values in C columns the values must occupy exactly
			// ceil(N/C) baselines. A wrapped label drops its own value one line
			// and shows up here as an extra distinct baseline - which is the
			// reported symptom, measured rather than described.
			const tops = await stats.locator('dd')
				.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)))
			expect(tops.length).toBeGreaterThanOrEqual(2)
			const expected = Math.ceil(tops.length / columns)
			expect(
				new Set(tops).size,
				`posture values sit on ${new Set(tops).size} baselines; ${expected} expected for ${tops.length} values in ${columns} columns`
			).toBe(expected)
		} finally {
			await context.close()
		}
	})

	test('the dashboard reconnects after its initial app entry fails to load', async ({ page }) => {
		let documents = 0
		let failedEntries = 0
		page.on('request', request => {
			if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++
		})
		await page.route('**/_app/immutable/entry/app.*.js', route => {
			if (documents > 1) return route.continue()
			failedEntries++
			return route.abort('connectionfailed')
		})

		await openOps(page)
		expect(failedEntries).toBeGreaterThan(0)
		expect(documents).toBe(2)
	})

	test('the DLQ workbench link navigates out and browser Back restores the live dashboard', async ({ page }) => {
		await openOps(page)
		const source = page.getByRole('link', { name: 'ops.js' })
		await expect(source).toHaveAttribute('href', /src\/live\/demos\/ops\.js$/)
		const workbench = page.getByTestId('ops-dlq-card').getByRole('link', { name: '/demos/outbound-webhooks' })
		await expect(workbench).toHaveAttribute('href', '/demos/outbound-webhooks')
		await workbench.click()
		await expect(page).toHaveURL(/\/demos\/outbound-webhooks$/)
		await expect(page.getByTestId('ow-controls-card')).toBeVisible()
		await page.goBack()
		await openOps(page, page.url())
		await expectDlqConsistent(page)
		const state = await dlqState(page)
		expect(state.total).toBeGreaterThanOrEqual(0)
	})
})
