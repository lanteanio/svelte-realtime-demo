import { test, expect } from '@playwright/test'
import { expectTouchTarget, openTouchPage } from './helpers.js'
import {
	checkpointSeq,
	entryRows,
	openOffline,
	pendingCount,
	postEntry,
	queuedRows,
	reconnect,
	simulateOffline,
	waitExactlyOnce
} from './offline-helpers.js'

test.describe.configure({ mode: 'serial' })

test.describe('/demos/offline', () => {
	test('guestbook display times stay in the hour before server receipt', async ({ page }) => {
		const times = [1, Date.now() + 60_000, null]
		let sent = 0
		await page.routeWebSocket(/\/ws(\?|$)/, socket => {
			const server = socket.connectToServer()
			socket.onMessage(frame => {
				let message
				try { message = JSON.parse(String(frame)) } catch { server.send(frame); return }
				if (message?.rpc === 'demos/offline/addEntry') {
					message.args[1] = times[sent++]
					server.send(JSON.stringify(message))
					return
				}
				server.send(frame)
			})
		})
		await openOffline(page)
		for (let i = 0; i < times.length; i++) {
			const text = 'guestbook-time-' + Date.now()
			await postEntry(page, text)
			await waitExactlyOnce(page, text)
			const time = entryRows(page, text).locator('[data-composed-at]')
			const receipt = Number(await time.getAttribute('data-received-at'))
			const composed = Number(await time.getAttribute('data-composed-at'))
			expect(sent).toBe(i + 1)
			expect(receipt).toBeGreaterThan(0)
			expect(receipt - composed).toBe(i === 0 ? 3_600_000 : 0)
		}
	})

	test('renders every queue state, composer control, exact-once disclosure, and source link', async ({ page }) => {
		await openOffline(page)
		await expect(page.getByRole('heading', { name: 'Offline queue: post now, sync later' })).toBeVisible()
		await expect(page.getByTestId('off-status-strip')).toContainText('0 queued edits')
		await expect(page.getByTestId('off-checkpoint-seq')).toHaveText(/^\d+$/)
		await expect(page.getByTestId('off-uploading')).toHaveCount(0)
		await expect(page.getByTestId('off-gap-badge')).toHaveCount(0)
		await expect(page.getByTestId('off-sim-card')).toContainText('Connected. Go offline')
		await expect(page.getByTestId('off-sim-toggle')).toHaveText('Go offline')
		const input = page.getByTestId('off-input')
		await expect(input).toHaveAttribute('maxlength', '200')
		await expect(input).toHaveAttribute('placeholder', 'Sign the guestbook...')
		// The label survives typing and narrow rungs; the promise the
		// placeholder used to carry is ordinary copy now.
		await expect(page.getByLabel('Sign the guestbook', { exact: true })).toBeVisible()
		await expect(page.getByTestId('off-composer-note')).toContainText('replays exactly once')
		await expect(page.getByTestId('off-checkpoint-gloss')).toContainText('last post the queue uploaded')
		await expect(page.getByTestId('off-post-button')).toBeDisabled()
		await input.fill('   ')
		await expect(page.getByTestId('off-post-button')).toBeDisabled()
		await input.fill('ready')
		await expect(page.getByTestId('off-post-button')).toBeEnabled()
		await input.fill('')
		await expect(page.getByTestId('off-error')).toHaveCount(0)
		await expect(page.getByText('persists the queue to IndexedDB', { exact: false })).toBeVisible()
		await expect(page.getByRole('link', { name: 'src/live/demos/offline.js' })).toHaveAttribute('href', /src\/live\/demos\/offline\.js$/)
	})

	test('online button and Enter posts propagate exactly once to a same-identity second tab', async ({ page, context }) => {
		await openOffline(page)
		const other = await context.newPage()
		await openOffline(other)
		try {
			const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`
			const byButton = `online-button-${stamp}`
			const byEnter = `online-enter-${stamp}`
			await postEntry(page, byButton)
			await postEntry(page, byEnter, true)
			for (const text of [byButton, byEnter]) {
				await Promise.all([waitExactlyOnce(page, text), waitExactlyOnce(other, text)])
			}
			expect(await pendingCount(page)).toBe(0)
			await expect(page.getByTestId('off-error')).toHaveCount(0)
		} finally {
			await other.close()
		}
	})

	test('in-page offline toggle queues three posts, advances the checkpoint, and replays each once', async ({ page }) => {
		test.setTimeout(120_000)
		await openOffline(page)
		const beforeCheckpoint = await checkpointSeq(page)
		const composer = page.getByTestId('off-input')
		const author = page.getByTestId('off-author')
		await expect(author).toContainText('Posting as')
		const originalY = (await composer.boundingBox()).y
		await simulateOffline(page)
		await expect(author).not.toContainText('Posting as')
		expect((await composer.boundingBox()).y).toBeCloseTo(originalY, 0)
		const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`
		const texts = [0, 1, 2].map((index) => `sim-${index}-${stamp}`)
		for (const text of texts) await postEntry(page, text)
		await expect.poll(() => pendingCount(page), { timeout: 15_000 }).toBe(3)
		await expect(page.getByTestId('off-queued-visible')).toHaveText('3')
		const composedTimes = []
		// The visitor's own words are on screen for the whole offline stretch,
		// as ghosts - and still NOT as confirmed entries, which is the half
		// that keeps the local echo from standing in for a server round trip.
		for (const text of texts) {
			await expect(queuedRows(page, text)).toHaveCount(1)
			await expect(entryRows(page, text)).toHaveCount(0)
			composedTimes.push(await queuedRows(page, text).locator('[data-composed-at]').getAttribute('data-composed-at'))
		}
		await expect(page.getByTestId('off-error')).toHaveCount(0)

		await reconnect(page)
		for (const [index, text] of texts.entries()) {
			await waitExactlyOnce(page, text)
			await expect(entryRows(page, text).locator('[data-composed-at]')).toHaveAttribute('data-composed-at', composedTimes[index])
		}
		// Reconciled, not merely joined by a real row beside the ghost.
		for (const text of texts) await expect(queuedRows(page, text)).toHaveCount(0)
		await expect.poll(() => checkpointSeq(page), { timeout: 10_000 }).toBeGreaterThan(beforeCheckpoint)
		await expect(page.getByTestId('off-gap-badge')).toHaveCount(0)
	})

	test('a queued mutation persists through a full page reload and drains exactly once', async ({ page }) => {
		test.setTimeout(120_000)
		await openOffline(page)
		await simulateOffline(page)
		const text = `reload-${Date.now()}-${Math.random().toString(16).slice(2)}`
		await postEntry(page, text)
		await expect.poll(() => pendingCount(page), { timeout: 15_000 }).toBe(1)
		await page.reload()
		await expect(page.getByTestId('off-pending-count')).toHaveText('0', { timeout: 60_000 })
		await waitExactlyOnce(page, text)
		await page.waitForTimeout(1_000)
		await expect(entryRows(page, text)).toHaveCount(1)
		await expect(page.getByTestId('off-gap-badge')).toHaveCount(0)
	})

	test('browser network-offline post replays exactly once on reconnect', async ({ page, context, browserName }) => {
		test.skip(browserName !== 'chromium', 'context.setOffline network emulation is exercised on chromium only')
		test.setTimeout(120_000)
		await openOffline(page)
		await context.setOffline(true)
		try {
			await expect(page.locator('.text-success')).toHaveCount(0, { timeout: 30_000 })
			// A genuine outage, not the in-page simulation: the card has to say
			// so rather than keep claiming "Connected" during the very scenario
			// this demo exists to show.
			await expect(page.getByTestId('off-down-badge')).toBeVisible({ timeout: 15_000 })
			await expect(page.getByTestId('off-sim-badge')).toHaveCount(0)
			await expect(page.getByTestId('off-sim-card')).not.toContainText('Connected.')
			const text = `network-offline-${Date.now()}-${Math.random().toString(16).slice(2)}`
			await postEntry(page, text)
			await expect.poll(() => pendingCount(page), { timeout: 15_000 }).toBe(1)
			await expect(page.getByTestId('off-error')).toHaveCount(0)
			await context.setOffline(false)
			// Approached from the down side, so this waits for a real recovery
			// rather than reading a card that was never offline.
			await expect(page.getByTestId('off-down-badge')).toHaveCount(0, { timeout: 60_000 })
			await expect(page.getByTestId('off-sim-card')).toContainText('Connected.')
			await expect(page.getByTestId('off-pending-count')).toHaveText('0', { timeout: 60_000 })
			await waitExactlyOnce(page, text)
			await page.waitForTimeout(1_000)
			await expect(entryRows(page, text)).toHaveCount(1)
		} finally {
			await context.setOffline(false)
		}
	})

	test('the offline toggle meets the 44px floor on a coarse-pointer rung', async ({ browser }) => {
		const { context, page } = await openTouchPage(browser)
		try {
			await openOffline(page)
			// The most-pressed control of the scripted flow was btn-sm, a third
			// smaller than the Post button it sits beside.
			await expectTouchTarget(page.getByTestId('off-sim-toggle'))
			// And Post itself, which was a bare `btn`: daisyUI sizes that at
			// 2.5rem = 40px, under the floor. Fixing the toggle alone left the
			// two controls of one flow disagreeing about the standard, with the
			// PRIMARY action being the one that missed it.
			await expectTouchTarget(page.getByTestId('off-post-button'))
		} finally {
			await context.close()
		}
	})
})
