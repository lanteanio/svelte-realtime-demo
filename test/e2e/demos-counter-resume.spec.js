import { test, expect } from '@playwright/test'
import { confirmAndClick, expectTouchTarget, openTouchPage, waitForWS } from './helpers.js'

// Exhaustive human-like coverage for /demos/counter-resume - a server-driven
// 1Hz counter (cluster-singleton cron -> Redis INCR) streamed with merge:'set'
// and replay:true. Drives the only interactive control (Reset) and the network
// path a real user exercises (DevTools -> Offline -> Online) and asserts REAL
// outcomes: the counter ticks live, freezes while offline, and on reconnect the
// RESUME path catches up to the latest value in a single frame and surfaces the
// SIZE and range of a gap. NOTE: merge:'set'
// coalesces the offline gap into one frame (the latest value), so the ledger
// does NOT gain a row per skipped tick - it gains one row carrying the gap
// count. (An earlier draft wrongly asserted individual intermediate rows; the
// run-1 diagnostic proved the coalescing. See the resume test.)
// Cross-replica behaviour lives in the .cluster.spec.js sibling.
//
// The counter is a global Redis count shared by every tab, so assertions
// are delta-based (advances / drops relative to a captured value), never on an
// absolute count. Tests run serially (workers=1) so the shared key is stable
// within a test.

async function open(page) {
	await page.goto('/demos/counter-resume')
	await waitForWS(page)
	// Gate on a real stream frame, not the pre-hydration '...' fallback.
	await expect(page.getByTestId('counter')).toHaveAttribute('data-hydrated', 'true', { timeout: 15_000 })
}

async function counterValue(page) {
	const raw = (await page.getByTestId('counter').textContent()) ?? ''
	return Number(raw.trim())
}

async function ledgerValues(page) {
	return page
		.locator('[data-testid="ledger-row"]')
		.evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-value'))))
}

test.describe('/demos/counter-resume', () => {
	test('hydrates and ticks live while connected', async ({ page }) => {
		test.setTimeout(20_000)
		await open(page)
		await expect(page.getByTestId('ws-status')).toHaveText('open')
		await expect(page.getByTestId('ws-status')).toHaveClass(/badge-success/)
		await expect(page.getByTestId('offline-elapsed')).toHaveCount(0)

		const start = await counterValue(page)
		expect(Number.isFinite(start)).toBe(true)
		// A 1Hz server tick must advance the visible counter by at least 2. The poll
		// resolves as soon as that holds (~2s at 1Hz); 8s is the ceiling, not the target.
		await expect
			.poll(() => counterValue(page), { timeout: 8_000 })
			.toBeGreaterThanOrEqual(start + 2)
	})

	test('the ledger records each tick, newest-first, tracking the live counter', async ({ page }) => {
		test.setTimeout(20_000)
		await open(page)
		await expect
			.poll(async () => (await ledgerValues(page)).length, { timeout: 10_000 })
			.toBeGreaterThanOrEqual(3)

		const vals = await ledgerValues(page)
		// Newest is prepended, and the counter is monotonic, so the ledger must be
		// non-increasing top-to-bottom.
		for (let i = 1; i < vals.length; i++) {
			expect(vals[i]).toBeLessThanOrEqual(vals[i - 1])
		}
		// The newest ledger row tracks the live counter (within one in-flight tick).
		const top = vals[0]
		const cur = await counterValue(page)
		expect(Math.abs(top - cur)).toBeLessThanOrEqual(1)
	})

	test('Reset drops the counter toward zero and clears stale ledger rows', async ({ page }) => {
		test.setTimeout(40_000)
		await open(page)
		// Let the counter climb to a clearly non-trivial value first.
		await expect.poll(() => counterValue(page), { timeout: 15_000 }).toBeGreaterThan(6)
		const before = await counterValue(page)

		await confirmAndClick(page.getByTestId('reset-button'))

		// Server sets the key to 0 and publishes 'set' 0; the visible counter must
		// fall well below its pre-reset value (a real reset, not a stall).
		await expect
			.poll(() => counterValue(page), { timeout: 8_000 })
			.toBeLessThan(before - 3)
		const low = await counterValue(page)

		// The client removes pre-reset rows and keeps fresh ticks. Poll
		// until at least one post-reset row has landed so .every() below is not
		// vacuously true, then assert no pre-reset (large) row survived.
		await expect.poll(async () => (await ledgerValues(page)).length, { timeout: 8_000 }).toBeGreaterThan(0)
		const vals = await ledgerValues(page)
		expect(vals.every((v) => v < before)).toBe(true)

		// Ticking resumes after the reset (the cron keeps firing).
		await expect.poll(() => counterValue(page), { timeout: 8_000 }).toBeGreaterThan(low)
	})

	test('offline freezes the counter, then reconnect catches up and marks the filled gap', async ({ page, context, browserName }) => {
		test.skip(browserName === 'webkit', 'Playwright WebKit context.setOffline(true) does not sever an already-open WebSocket')
		test.setTimeout(60_000)
		await open(page)
		await expect.poll(() => counterValue(page), { timeout: 10_000 }).toBeGreaterThan(1)

		const counter = page.getByTestId('counter')
		const onlineColor = await counter.evaluate(el => getComputedStyle(el).color)
		// --- go offline ---
		await context.setOffline(true)
		// The layout status leaves 'open' (the socket is dead) and the counter dims.
		await expect(page.getByTestId('ws-status')).not.toHaveText('open', { timeout: 15_000 })
		await expect(counter).not.toHaveCSS('color', onlineColor)
		// Let any in-flight frame settle, then capture the frozen value.
		await page.waitForTimeout(300)
		const frozen = await counterValue(page)

		const OFFLINE_MS = 8_000
		await page.waitForTimeout(OFFLINE_MS)
		// No events can arrive while offline: the counter is frozen.
		expect(await counterValue(page)).toBe(frozen)

		// --- back online ---
		await context.setOffline(false)
		await waitForWS(page) // status returns to 'open'
		// The counter catches up past the frozen value (~1 tick/s during the gap).
		await expect
			.poll(() => counterValue(page), { timeout: 20_000 })
			.toBeGreaterThanOrEqual(frozen + 4)
		const final = await counterValue(page)

		// RESUME PROOF (honest to merge:'set'): reconnect does NOT reload the page
		// (the ledger keeps its pre-offline rows) and it does NOT deliver each
		// skipped tick as its own row - merge:'set' coalesces the whole offline
		// gap into a single frame carrying the latest value. What the resume path
		// DOES surface in the UI is the SIZE of the gap it filled: the newest
		// ledger row names the skipped ticks between values, which are the
		// ticks skipped while offline. We assert a MULTI-tick gap badge, matching
		// the offline window. That badge is a client-side value delta, so on its
		// OWN it CANNOT distinguish coalesced-resume from a value-identical refetch;
		// this test therefore proves catch-up + gap accounting, not resume-vs-
		// refetch. (Empirically there is no client-visible wire artifact to assert
		// on either: capturing every inbound frame across the reconnect socket for
		// the substring "__replay" yields ZERO matches - the client receives only
		// the coalesced latest value on the normal topic.)
		const badges = page.getByTestId('gap-badge')
		const gaps = await badges.evaluateAll(nodes => nodes.map(node => Number(node.dataset.gapSize)))
		const maxGap = Math.max(0, ...gaps)
		const largestGap = badges.and(page.locator(`[data-gap-size="${maxGap}"]`)).first()
		const received = Number(await largestGap.locator('..').getAttribute('data-value'))
		await expect(largestGap).toHaveText(`Skipped ticks ${received - maxGap} to ${received - 1}`)
		const vals = await ledgerValues(page)
		console.log(
			`[counter-resume resume diag] frozen=${frozen} final=${final} maxGap=${maxGap} ledger=${JSON.stringify(vals)}`
		)
		expect(
			maxGap,
			`expected a multi-tick gap after a ${OFFLINE_MS}ms offline window; frozen=${frozen} final=${final} ledger=${JSON.stringify(vals)}`
		).toBeGreaterThanOrEqual(4)
	})

	test('two tabs converge on the same counter (single-instance broadcast)', async ({ browser }) => {
		test.setTimeout(30_000)
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await open(a)
			await open(b)
			// A convergence check ALONE is a false positive: both tabs hydrate to the
			// SAME global Redis value, so abs(a-b)<=1 already holds at t=0 even if the
			// live broadcast to tab B is dead. First prove B receives live ticks (its
			// own counter advances on its own socket)...
			const startB = await counterValue(b)
			await expect.poll(() => counterValue(b), { timeout: 12_000 }).toBeGreaterThanOrEqual(startB + 2)
			// ...THEN prove both tabs, fed by the same broadcast, stay in lockstep
			// within a single in-flight tick.
			await expect
				.poll(async () => Math.abs((await counterValue(a)) - (await counterValue(b))), {
					timeout: 12_000,
				})
				.toBeLessThanOrEqual(1)
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('the in-page drop severs, counts the outage, recovers itself, and the resume badge marks the gap', async ({ page }) => {
		test.setTimeout(60_000)
		await open(page)
		await expect.poll(() => counterValue(page), { timeout: 10_000 }).toBeGreaterThan(1)

		await page.getByTestId('drop-connection').click()
		await expect(page.getByTestId('drop-connection')).toBeDisabled()
		await expect(page.getByTestId('ws-status')).not.toHaveText('open', { timeout: 10_000 })
		await expect(page.getByTestId('ws-status')).not.toHaveClass(/badge-success/)
		// The outage announces itself and counts up while it lasts.
		await expect(page.getByTestId('offline-elapsed')).toBeVisible()
		await expect
			.poll(async () => Number(((await page.getByTestId('offline-elapsed').textContent()) ?? '').match(/offline for (\d+)s/)?.[1] ?? 0), { timeout: 8_000 })
			.toBeGreaterThanOrEqual(2)
		await page.waitForTimeout(300)
		const frozen = await counterValue(page)
		await page.waitForTimeout(2_000)
		expect(await counterValue(page)).toBe(frozen)

		// The window closes on its own: no second interaction required.
		await expect(page.getByTestId('ws-status')).toHaveText('open', { timeout: 25_000 })
		await expect(page.getByTestId('offline-elapsed')).toHaveCount(0)
		await expect(page.getByTestId('drop-connection')).toBeEnabled()
		await expect
			.poll(() => counterValue(page), { timeout: 20_000 })
			.toBeGreaterThanOrEqual(frozen + 4)
		const gaps = await page.getByTestId('gap-badge').evaluateAll(nodes => nodes.map(node => Number(node.dataset.gapSize)))
		expect(Math.max(0, ...gaps), `expected a multi-tick gap after the in-page outage; gaps=${JSON.stringify(gaps)}`).toBeGreaterThanOrEqual(4)
	})

	test('a prepend does not rebuild the rows below it, and timestamps carry milliseconds', async ({ page }) => {
		test.setTimeout(30_000)
		await open(page)
		await expect.poll(async () => (await ledgerValues(page)).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1)
		const row = await page.locator('[data-testid="ledger-row"]').first().elementHandle()
		const rowValue = await row.getAttribute('data-value')
		await expect(page.locator('[data-testid="ledger-row"]').first().locator('span').first()).toHaveText(/^\d{2}:\d{2}:\d{2}\.\d{3}$/)

		// Two more ticks land on top...
		await expect
			.poll(async () => (await ledgerValues(page))[0], { timeout: 10_000 })
			.toBeGreaterThanOrEqual(Number(rowValue) + 2)
		// ...and the original row is still the SAME DOM node, not a
		// recreated copy: keys identify entries, not positions.
		expect(await row.evaluate((el) => el.isConnected)).toBe(true)
		expect(await row.getAttribute('data-value')).toBe(rowValue)
	})

	test('the page states the counter is shared before the control that resets it', async ({ page }) => {
		await open(page)
		await expect(page.getByTestId('reset-shared-note')).toContainText('every connected visitor')
		await expect(page.getByTestId('drop-connection')).toContainText('Drop the connection')
	})

	test('primary controls meet the 44px floor on a coarse-pointer rung', async ({ browser }) => {
		const { context, page } = await openTouchPage(browser)
		try {
			await open(page)
			await expectTouchTarget(page.getByTestId('drop-connection'))
			await expectTouchTarget(page.getByTestId('reset-button'))
		} finally {
			await context.close()
		}
	})

	for (const resets of [1, 2]) test('the ledger records each reset once when the next tick arrives first (resets: ' + resets + ')', async ({ browser, page }) => {
		const writer = await browser.newPage()
		const delayed = []
		let subsequent = false
		await page.routeWebSocket(/\/ws(\?|$)/, socket => {
			const server = socket.connectToServer()
			server.onMessage(frame => {
				if (typeof frame === 'string' && frame.includes('demos:counter:tick')) {
					const event = JSON.parse(frame)
					if (event.topic === 'demos:counter:tick' && event.event === 'set') {
						if (event.data?.value === 0) {
							delayed.push(() => socket.send(frame))
							return
						}
						if (delayed.length > 0 && delayed.length < resets) return
						if (delayed.length === resets) subsequent = true
					}
				}
				socket.send(frame)
			})
		})
		try {
			await Promise.all([open(writer), open(page)])
			await expect.poll(() => counterValue(page)).toBeGreaterThan(4)
			const previous = await counterValue(page)
			const zeros = page.locator('[data-testid="ledger-row"][data-value="0"]')
			const before = await zeros.count()
			for (let n = 1; n <= resets; n++) {
				await confirmAndClick(writer.getByTestId('reset-button'))
				await expect.poll(() => delayed.length).toBe(n)
			}
			await expect.poll(() => subsequent).toBe(true)
			await expect.poll(() => counterValue(page)).toBeLessThan(previous)
			await expect(zeros).toHaveCount(before + resets)
			const current = await counterValue(page)
			expect(current).toBeGreaterThan(0)
			for (const deliver of delayed) deliver()
			await expect.poll(() => counterValue(page)).toBeGreaterThan(current)
			await expect(zeros).toHaveCount(before + resets)
			expect(await ledgerValues(page)).toContain(previous)
		} finally {
			await writer.close()
		}
	})

	test('a late reset reply preserves newer ticks and a lost confirmation preserves local history', async ({ page }) => {
		let pending, release
		await page.routeWebSocket(/\/ws(\?|$)/, socket => {
			const server = socket.connectToServer()
			socket.onMessage(raw => {
				let frame
				try { frame = JSON.parse(String(raw)) } catch { /* forward other frames */ }
				if (frame?.rpc === 'demos/counter-resume/reset') pending = frame.id
				server.send(raw)
			})
			server.onMessage(raw => {
				let frame
				try { frame = JSON.parse(String(raw)) } catch { /* forward other frames */ }
				if (pending && frame?.topic === '__rpc' && frame.event === pending) {
					release = success => socket.send(success ? raw : JSON.stringify({
						...frame, data: { ok: false, code: 'UNAVAILABLE', error: 'Confirmation unavailable' }
					}))
					return
				}
				socket.send(raw)
			})
		})
		await open(page)
		await expect.poll(() => counterValue(page)).toBeGreaterThan(4)
		const button = page.getByTestId('reset-button')
		const before = await counterValue(page)
		await confirmAndClick(button)
		await expect.poll(() => Boolean(release)).toBe(true)
		await expect(button).toBeDisabled()
		await expect.poll(() => ledgerValues(page)).toContain(0)
		await expect.poll(() => counterValue(page)).toBeGreaterThan(0)
		const first = await counterValue(page)
		release(true)
		await expect(button).toBeEnabled()
		const retained = await ledgerValues(page)
		expect(retained).toContain(first)
		expect(retained).not.toContain(before)
		release = null
		await expect.poll(() => counterValue(page)).toBeGreaterThan(3)
		const prior = await counterValue(page)
		await confirmAndClick(button)
		await expect.poll(() => Boolean(release)).toBe(true)
		release(false)
		await expect(page.getByRole('alert')).toContainText('could not confirm')
		await expect(button).toBeEnabled()
		expect(await ledgerValues(page)).toContain(prior)
	})

	test('reset changes the shared counter but clears only the local ledger', async ({ browser }) => {
		test.setTimeout(40_000)
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await open(a)
			await open(b)
			await expect.poll(() => counterValue(a), { timeout: 15_000 }).toBeGreaterThan(6)
			await expect.poll(async () => (await ledgerValues(b))[0]).toBeGreaterThan(6)
			const [beforeB] = await ledgerValues(b)
			const message = await confirmAndClick(a.getByTestId('reset-button'))
			expect(message).toContain('Reset the counter for everyone and clear only your local ledger?')
			await expect.poll(() => counterValue(b)).toBeLessThan(beforeB - 3)
			expect(await ledgerValues(b)).toContain(beforeB)
			await expect.poll(async () => (await ledgerValues(a)).every(n => n < 4)).toBe(true)
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})
})
