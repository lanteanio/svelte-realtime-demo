import { test, expect } from '@playwright/test'
import { confirmAndClick, dismissConfirmation, refuseRpc, waitForWS } from './helpers.js'
import { setSessionTenant } from './tenants-helpers.js'
import { degradationPolicy } from '../../src/lib/server/redis-breakers.js'

// Exhaustive human-like coverage for /demos/checkout - the idempotency demo.
// Drives Place Order, Retry x5 (same key), Reset, and asserts REAL outcomes:
// a fresh click increments by exactly one, five same-key RPCs increment by
// exactly one (four cached), the history labels each retry, Reset zeroes the
// counter and clears history, and the live counter syncs across tabs.
//
// The counter is a single cluster-shared Redis key, so tests read the count
// before acting and assert the delta rather than an absolute value (except
// the Reset test, which asserts zero). The cross-replica assertions live in
// demos-checkout.cluster.spec.js.

async function readCount(page) {
	return Number((await page.getByTestId('checkout-count').textContent())?.trim() || 0)
}

async function open(page) {
	await page.goto('/demos/checkout')
	await waitForWS(page)
	// Wait for the authoritative count before measuring an order's effect.
	await expect(page.getByTestId('checkout-count')).toHaveAttribute('data-hydrated', 'true', { timeout: 10_000 })
}

test.describe('/demos/checkout idempotency', () => {
	test('a refused total recovers without reconnecting or displaying a made-up zero', async ({ page }) => {
		const seen = await refuseRpc(page, 'demos/checkout/count', { retryAfter: 2000 })
		await page.goto('/demos/checkout')
		await expect.poll(() => seen.attempts).toBe(1)
		const total = page.getByTestId('checkout-count')
		await expect(total).toHaveText('Unavailable')
		await expect(total).toHaveAttribute('data-hydrated', 'false')
		await expect(total).toHaveAttribute('data-hydrated', 'true', { timeout: 10_000 })
		const before = await readCount(page)
		await page.getByTestId('checkout-place').click()
		await expect(total).toHaveText(String(before + 1))
		expect(seen.attempts).toBe(2)
		expect(seen.connections).toBe(1)
	})

	test('checkout opened without a confirmed connection cannot queue actions', async ({ page }) => {
		let release
		const gate = new Promise(resolve => { release = resolve })
		await page.routeWebSocket(/\/ws(\?|$)/, async client => {
			await gate
			client.connectToServer()
		})
		await page.goto('/demos/checkout')
		const place = page.getByTestId('checkout-place')
		try {
			const reason = page.getByTestId('checkout-connection')
			await expect(reason).toBeVisible()
			for (const name of ['place', 'retry', 'reset']) {
				const button = page.getByTestId('checkout-' + name)
				await expect(button).toBeDisabled()
				await expect(button).toHaveAccessibleDescription(await reason.innerText())
				await button.evaluate(el => el.click())
			}
			await expect(page.getByRole('dialog')).toHaveCount(0)
		} finally { release() }
		await expect(place).toBeEnabled()
		await expect(page.getByTestId('checkout-count')).toHaveAttribute('data-hydrated', 'true')
		await place.click()
		await expect(page.getByTestId('checkout-history-row')).toHaveCount(1)
	})

	test('the storage notice describes live updates outside checkout', async ({ page }) => {
		let client
		await page.routeWebSocket(/\/ws(\?|$)/, ws => { client = ws; ws.connectToServer() })
		await page.goto('/demos/effect')
		await waitForWS(page)
		const send = (event, data) => client.send(JSON.stringify({ topic: '__realtime', event, data }))
		send('degraded', degradationPolicy.onDegraded({ from: 'healthy', to: 'broken' }))
		const notice = page.locator('#service-notice')
		await expect(notice).toContainText('Real-time updates paused')
		await expect(notice).not.toContainText(/checkout/i)
		send('recovered', degradationPolicy.onRecovered({ from: 'broken', to: 'healthy' }))
		await expect(notice).toHaveText('Shared storage is back.')
	})

	test('reconnecting to healthy storage ends an outage missed while offline', async ({ page }) => {
		let first
		let connections = 0
		let release
		const held = new Promise(resolve => { release = resolve })
		await page.routeWebSocket(/\/ws(\?|$)/, async client => {
			connections++
			if (connections === 1) first = client
			else await held
			client.connectToServer()
		})
		await open(page)
		const place = page.getByTestId('checkout-place')
		const notice = page.locator('#service-notice')
		const down = degradationPolicy.onDegraded({ from: 'healthy', to: 'broken' })
		first.send(JSON.stringify({ topic: '__realtime', event: 'degraded', data: down }))
		await expect(place).toBeDisabled()
		const reason = await notice.textContent()
		await first.close({ code: 1012 })
		await expect.poll(() => connections).toBe(2)
		await expect(place).toBeDisabled()
		await expect(notice).toHaveText(reason)
		release()
		await expect(notice).toHaveText('Shared storage is back.')
		await expect(place).toBeEnabled()
		await expect(page.getByTestId('checkout-history-row')).toHaveCount(0)
		await place.click()
		await expect(page.getByTestId('checkout-history-row')).toHaveCount(1)
	})

	test('storage notices pause checkout once and preserve focus through recovery', async ({ page }) => {
		let client
		const calls = []
		await page.routeWebSocket(/\/ws(\?|$)/, ws => {
			client = ws
			const server = ws.connectToServer()
			ws.onMessage(frame => {
				if (/demos\/checkout\/(placeOrder|reset)"/.test(String(frame))) calls.push(frame)
				server.send(frame)
			})
		})
		await open(page)
		const send = (event, data) => client.send(JSON.stringify({ topic: '__realtime', event, data }))
		const down = degradationPolicy.onDegraded({ from: 'closed', to: 'open' })
		const up = degradationPolicy.onRecovered({ from: 'half-open', to: 'closed' })
		const notice = page.locator('#service-notice')
		await expect(notice).toHaveAttribute('role', 'status')
		await expect(notice).toHaveAttribute('aria-live', 'polite')
		await notice.evaluate(node => {
			const updates = []
			new MutationObserver(() => {
				if (node.textContent) updates.push(node.textContent)
				node.dataset.updates = JSON.stringify(updates)
			}).observe(node, { childList: true, subtree: true, characterData: true })
		})
		const place = page.getByTestId('checkout-place')
		const reset = page.getByTestId('checkout-reset')
		const retry = page.getByTestId('checkout-retry')
		await place.focus()
		send('recovered', up)
		send('degraded', down)
		await expect(notice).toBeVisible()
		await expect(notice).toHaveText(/^Real-time updates paused because shared storage is unavailable\. Check again after .+\.$/)
		const reason = await notice.textContent()
		await expect(place).toBeFocused()
		await expect(place).toHaveAccessibleDescription('Checkout is paused. ' + reason)
		for (const button of [place, reset, retry]) await expect(button).toBeDisabled()
		await page.keyboard.press('Enter')
		await retry.evaluate(button => button.click())
		await reset.evaluate(button => button.click())
		await expect(page.getByRole('dialog')).toHaveCount(0)
		send('degraded', { mitigation: { ...down.mitigation, retryAfterMs: 120000 } })
		send('protocol-stale', { client: 1, server: 2 })
		await expect(page.getByTestId('outdated-banner')).toBeVisible()
		await expect(notice).toHaveText(reason)
		send('recovered', up)
		const restored = 'Shared storage is back.'
		await expect(notice).toHaveText(restored)
		await expect(place).toBeFocused()
		await expect(place).toBeEnabled()
		send('recovered', up)
		await reset.click()
		await expect(page.getByRole('dialog')).toBeVisible()
		send('degraded', { mitigation: { messageKey: 'unknown', bannerCopy: 'Raw text', rpcs: ['demos/checkout/reset'] } })
		const fallback = 'Some actions are paused while the service is unavailable.'
		await expect(notice).toHaveText(fallback)
		await page.getByTestId('reset-confirm').click()
		await expect(reset).toBeDisabled()
		await expect(place).toBeEnabled()
		send('recovered', { recovery: { messageKey: 'unknown' } })
		await expect(notice).toHaveText('Service restored.')
		await expect(notice).toHaveAttribute('data-updates', JSON.stringify([reason, restored, fallback, 'Service restored.']))
		await expect(page.getByTestId('outdated-banner')).toBeVisible()
		await expect(reset).toBeEnabled()
		expect(calls).toEqual([])
		await place.click()
		await expect(page.getByTestId('checkout-history-row')).toHaveCount(1)
		expect(calls).toHaveLength(1)
	})

	test('the source link leaves the live demo open', async ({ context, page }) => {
		const source = 'https://github.com/lanteanio/svelte-realtime-demo/blob/main/src/live/demos/checkout.js'
		await context.route(source, route => route.fulfill({ contentType: 'text/plain', body: 'Checkout source' }))
		await open(page)
		const [sourcePage] = await Promise.all([
			page.waitForEvent('popup'),
			page.getByRole('link', { name: 'checkout.js' }).click()
		])
		await expect(sourcePage).toHaveURL(source)
		await expect(page).toHaveURL(/\/demos\/checkout$/)
		await expect(page.getByTestId('checkout-count')).toHaveAttribute('data-hydrated', 'true')
		await sourcePage.close()
	})

	// The copy instructs Retry, and Retry is the only control that shows the
	// page's point - but Place Order was the visual primary and came first, so
	// the click magnet was the CONTROL case, which increments the counter and
	// demonstrates nothing about idempotency. Asserted by comparing the two
	// buttons rather than by naming a class on one: a check for `btn-primary`
	// on Retry would pass while Place Order kept it too, which is exactly the
	// state being fixed.
	test('the instructed control is the visually primary one, and leads', async ({ page }) => {
		await open(page)
		const buttons = page.locator('button[data-testid^="checkout-"]')
		const order = await buttons.evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')))
		expect(order.indexOf('checkout-retry'), 'the instructed button leads')
			.toBeLessThan(order.indexOf('checkout-place'))
		await expect(page.getByTestId('checkout-retry')).toHaveClass(/btn-primary/)
		await expect(page.getByTestId('checkout-place')).not.toHaveClass(/btn-primary/)
	})

	// The page promised "under double-click" and then absorbed a real
	// double-click in a disabled button, so what a visitor could actually
	// perform was defended by the UI, not by the primitive. The heading and
	// the note now say what is true; the note is the load-bearing half,
	// because a heading alone can be read as the lockout being the guarantee.
	test('the page names the lockout instead of letting it pass for the guarantee', async ({ page }) => {
		await open(page)
		await expect(page.getByRole('heading', { level: 1 })).toHaveText('Idempotency under a retry storm')
		const note = page.getByTestId('checkout-lockout-note')
		await expect(note).toContainText('UI lockout, not idempotency')
		await expect(note).toContainText('five real overlapping RPCs')
		// And the lockout it describes is real, or the note is the new lie.
		//
		// Latched from inside the page rather than sampled from outside it. The
		// lockout is open only while the five RPCs are in flight, measured at
		// 7-10ms, and `toBeDisabled()` cannot evaluate until the click has
		// round-tripped out of the browser - so under load the window closes
		// before the first poll and every later one sees the settled state. That
		// made this assertion racy by construction: it was sampling a 9ms
		// transient, and passing only when the first poll happened to land
		// inside it. A MutationObserver installed BEFORE the click cannot miss
		// the transition however short it is, and it still fails if the lockout
		// never engages, which is the guarantee actually under test.
		await page.evaluate(() => {
			const target = document.querySelector('[data-testid="checkout-place"]')
			window.__lockoutSeen = target.hasAttribute('disabled')
			new MutationObserver(() => {
				if (target.hasAttribute('disabled')) window.__lockoutSeen = true
			}).observe(target, { attributes: true, attributeFilter: ['disabled'] })
		})
		await page.getByTestId('checkout-retry').click()
		// Settle on the storm finishing, so the latch is read after the window
		// it is meant to have caught rather than before it opened.
		await expect(page.getByTestId('checkout-retry')).toBeEnabled({ timeout: 10_000 })
		expect(
			await page.evaluate(() => window.__lockoutSeen),
			'Place Order must be locked out while the retry storm is in flight'
		).toBe(true)
	})

	test('Place Order increments the counter by exactly one per click', async ({ page }) => {
		await open(page)
		const before = await readCount(page)
		await page.getByTestId('checkout-place').click()
		await expect(page.getByTestId('checkout-count')).toHaveText(String(before + 1), { timeout: 10_000 })
		await page.getByTestId('checkout-place').click()
		await expect(page.getByTestId('checkout-count')).toHaveText(String(before + 2), { timeout: 10_000 })

		// The history records each fresh intent with its own key and the
		// returned count.
		await expect(page.getByTestId('checkout-history-row')).toHaveCount(2)
		await expect(page.getByTestId('checkout-history-label').first()).toHaveText('fresh')
	})

	test('Retry x5 with one idempotency key increments by exactly one, not five', async ({ page }) => {
		const calls = []
		page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
			if (typeof payload !== 'string') return
			let frame
			try { frame = JSON.parse(payload) } catch { return }
			if (frame?.rpc === 'demos/checkout/placeOrder') calls.push(frame)
		}))
		await open(page)
		const before = await readCount(page)
		await page.getByTestId('checkout-retry').click()

		// Only the first of five RPCs runs the handler; the counter moves by 1.
		await expect(page.getByTestId('checkout-count')).toHaveText(String(before + 1), { timeout: 10_000 })

		// The labels distinguish attempts. Every reply carries the same count.
		const counts = page.getByTestId('checkout-history-count')
		await expect(counts).toHaveCount(5, { timeout: 10_000 })
		expect(calls).toHaveLength(5)
		expect(new Set(calls.map(call => call.id)).size).toBe(5)
		expect(calls[0].idempotencyKey).toBeTruthy()
		expect(new Set(calls.map(call => call.idempotencyKey)).size).toBe(1)
		for (const text of await counts.allTextContents()) {
			expect(text).toBe(`count = ${before + 1}`)
		}
		const labels = await page.getByTestId('checkout-history-label').allTextContents()
		expect(labels.sort()).toEqual(['first request', 'retry 1', 'retry 2', 'retry 3', 'retry 4'])
	})

	// The history each-key embedded the array index, so a prepend re-keyed
	// every existing row and Svelte destroyed and rebuilt the whole list -
	// defeating the point of a keyed each. Asserted on IDENTITY, since a
	// rebuilt list looks identical in the DOM: stamp the existing nodes, add a
	// row, and require the stamped ones to have survived. Counting rows or
	// reading their text would pass either way.
	test('adding history preserves the existing rows instead of rebuilding them', async ({ page }) => {
		await open(page)
		await page.getByTestId('checkout-retry').click()
		await expect(page.getByTestId('checkout-history-row')).toHaveCount(5)

		await page.getByTestId('checkout-history-row').evaluateAll((rows) => {
			rows.forEach((row, i) => { row.dataset.survivor = String(i) })
		})
		await page.getByTestId('checkout-place').click()
		await expect(page.getByTestId('checkout-history-row')).toHaveCount(6)

		const survivors = await page.getByTestId('checkout-history-row')
			.evaluateAll((rows) => rows.filter((row) => row.dataset.survivor !== undefined).length)
		expect(survivors, 'the five pre-existing rows must be the same nodes, not rebuilt copies').toBe(5)
	})

	// The burst's only feedback was a dimmed button, and Promise.all made five
	// RPCs land as one atomic +1 - so the "five rapid RPCs" the copy promises
	// were never perceivable as five events, and on a slow link the page looks
	// inert for the whole round trip. Slowing the server's frames is what makes
	// the in-flight state observable at all: on localhost every reply settles
	// within a millisecond or two, so a bare click would sample the finished
	// state and the pin would be on nothing.
	test('a burst in flight says so, instead of looking inert until it lands', async ({ page }) => {
		const SERVER_DELAY = 800
		await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
			const server = ws.connectToServer()
			ws.onMessage((m) => server.send(m))
			server.onMessage((m) => { setTimeout(() => ws.send(m), SERVER_DELAY) })
		})
		await open(page)

		await page.getByTestId('checkout-retry').click()
		// Read both properties atomically, well inside the delay window: a
		// two-step assertion could race the delayed frames between the checks.
		await expect
			.poll(() => page.getByTestId('checkout-retry')
				.evaluate((el) => ({ disabled: el.disabled, text: el.textContent.trim() })))
			.toEqual({ disabled: true, text: 'Retry x5 (0/5 settled)' })

		// And it resolves to the whole burst rather than sticking on the count.
		await expect(page.getByTestId('checkout-history-row')).toHaveCount(5, { timeout: 15_000 })
		await expect(page.getByTestId('checkout-retry')).toHaveText('Retry x5 (same key)')

		await page.getByTestId('checkout-place').click()
		await expect(page.getByTestId('checkout-retry')).toBeDisabled()
		await expect(page.getByTestId('checkout-retry')).toHaveText('Retry x5 (same key)')
		await expect(page.getByTestId('checkout-history-row')).toHaveCount(6)
	})

	test('Reset zeroes the counter and clears the client history', async ({ page }) => {
		await open(page)
		// Seed some state first so the reset is observable, and settle on the
		// COUNTER rather than on the history row. The two arrive by different
		// deliveries: the row is appended when the RPC RESPONSE returns, while
		// the counter only moves when the live stream's PUBLISH lands. A baseline
		// read off the row therefore samples a counter the publish has not
		// reached yet; the publish then arrives during the dismiss round trip,
		// and the unchanged-after-cancel assertion below compares a settled value
		// against a stale baseline. Same read-then-act order the two tests above
		// already use.
		const seeded = await readCount(page)
		await page.getByTestId('checkout-place').click()
		await expect(page.getByTestId('checkout-count')).toHaveText(String(seeded + 1), { timeout: 10_000 })
		await expect(page.getByTestId('checkout-history-row')).not.toHaveCount(0)

		const beforeCancel = await readCount(page)
		const historyBeforeCancel = await page.getByTestId('checkout-history-row').count()
		await page.evaluate(() => { window.confirm = () => false })
		const reset = page.getByTestId('checkout-reset')
		await reset.click()
		const dialog = page.getByRole('dialog')
		await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
		await page.keyboard.press('Escape')
		await expect(dialog).toBeHidden()
		await expect(reset).toBeFocused()
		const warning = await dismissConfirmation(page.getByTestId('checkout-reset'))
		expect(warning).toContain('Reset the checkout counter and history?')
		await expect(page.getByTestId('checkout-count')).toHaveText(String(beforeCancel))
		await expect(page.getByTestId('checkout-history-row')).toHaveCount(historyBeforeCancel)
		await expect(page.getByTestId('checkout-reset')).toHaveClass(/btn-outline/)
		await expect(page.getByTestId('checkout-reset')).toHaveClass(/btn-error/)

		await confirmAndClick(page.getByTestId('checkout-reset'))
		await expect(page.getByTestId('checkout-count')).toHaveText('0', { timeout: 10_000 })
		// The history list is client-side and is dropped on reset.
		await expect(page.getByTestId('checkout-history')).toHaveCount(0)
	})

	test('a client-side navigation cancels a pending confirmation', async ({ page }) => {
		await open(page)
		await page.getByTestId('checkout-reset').click()
		await expect(page.getByRole('dialog')).toBeVisible()
		await page.evaluate(() => {
			window.stillMounted = true
			document.querySelector('a[href="/"]').click()
		})
		await page.waitForURL(/\/$/)
		expect(await page.evaluate(() => window.stillMounted)).toBe(true)
		await expect(page.getByRole('dialog')).toBeHidden()
	})

	test('the counter survives a reload (live stream re-fetches from Redis)', async ({ page }) => {
		await open(page)
		await confirmAndClick(page.getByTestId('checkout-reset'))
		await expect(page.getByTestId('checkout-count')).toHaveText('0', { timeout: 10_000 })
		await page.getByTestId('checkout-place').click()
		await expect(page.getByTestId('checkout-count')).toHaveText('1', { timeout: 10_000 })

		await page.reload()
		await waitForWS(page)
		await expect(page.getByTestId('checkout-count')).toHaveText('1', { timeout: 10_000 })
	})

	test('Acme, Globex, and public visitors share the live order counter', async ({ browser }) => {
		test.setTimeout(60_000)
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const ctxPublic = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const publicPage = await ctxPublic.newPage()
		try {
			await Promise.all([setSessionTenant(a, 'acme'), setSessionTenant(b, 'globex')])
			const visitors = [a, b, publicPage]
			await Promise.all(visitors.map(open))
			const before = await readCount(a)

			await a.getByTestId('checkout-place').click()
			for (const page of visitors) await expect(page.getByTestId('checkout-count')).toHaveText(String(before + 1))
			await confirmAndClick(b.getByTestId('checkout-reset'))
			for (const page of visitors) await expect(page.getByTestId('checkout-count')).toHaveText('0')
			const alias = (await b.getByTestId('visitor-name').textContent()).trim()
			await expect(a.getByTestId('reset-notice')).toHaveText('Checkout counter reset by ' + alias + '.')
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close(), ctxPublic.close()])
		}
	})
})
