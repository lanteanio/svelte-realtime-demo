import { test, expect } from '@playwright/test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createGalleryPresence } from '../../src/lib/server/gallery-presence.js'
import { contrastOfComputed, expectTouchTarget, openTouchPage, refuseRpc, waitForWS } from './helpers.js'
import { waitForBidder, watchRecipientIds } from './auction-helpers.js'
import { skipVisitorCookie } from './visitor-demo-helpers.js'

const RUN = `e2e-${Date.now()}`

test.describe.configure({ mode: 'serial' })

/**
 * Wait for every page to signal `push-ready` (WS open + onPush handler
 * registered). The server's `live.push` to a bidder fans out via the
 * per-userId registry; if the bidder's WS isn't open yet, the registry
 * lookup misses and the push routes via the cluster registry OR drops.
 * The `[N bidders]` count in the seller's listing form is driven by
 * presence and arrives EARLIER than the push registry is populated, so
 * polling that alone is insufficient.
 */
async function waitForPushReady(...pages) {
	await Promise.all(pages.map(page => waitForWS(page)))
	await Promise.all(pages.map(page => expect(page.getByTestId('push-ready')).toBeAttached({ timeout: 10_000 })))
}

test.describe('/demos/auctions', () => {
	test('form exposes exact caps and prevents empty or reserve-below-start listings', async ({ page }) => {
		await page.goto('/demos/auctions')
		// The form's enabled/disabled behaviour is driven by client state, so
		// every assertion below is about a page that has hydrated. Without this
		// gate a fill lands on the DOM while the component's state never sees
		// it, and the button that never enables reads as a validation bug
		// rather than as a page that was not ready.
		await waitForWS(page)
		await expect(page.getByRole('heading', { level: 1 })).toHaveText('Auctions: deadline-bounded bid race')
		await expect(page.getByTestId('inbox-empty')).toBeVisible()
		await expect(page.getByTestId('active-section')).toBeVisible()
		await expect(page.getByTestId('recent-section')).toBeVisible()

		const item = page.getByTestId('list-item-input')
		const start = page.getByTestId('list-start-input')
		const reserve = page.getByTestId('list-reserve-input')
		const duration = page.getByTestId('list-duration-input')
		const submit = page.getByTestId('list-submit')
		await expect(item).toHaveAttribute('maxlength', '60')
		await expect(start).toHaveAttribute('min', '0')
		await expect(start).toHaveAttribute('max', '1000000')
		await expect(duration).toHaveAttribute('min', '3')
		await expect(duration).toHaveAttribute('max', '30')
		await expect(duration).toHaveAttribute('step', '1')
		await expect(submit).toBeDisabled()
		await item.fill('Constraint check')
		await expect(submit).toBeEnabled()
		await start.fill('30')
		await expect(reserve).toHaveAttribute('min', '30')
		await expect(submit).toBeDisabled()
		await reserve.fill('30')
		await expect(submit).toBeEnabled()
		await item.fill('   ')
		await expect(submit).toBeDisabled()
	})

	test('alone listing closes immediately as no-bidders and enters the recent feed', async ({ page, baseURL }) => {
		// "Alone" requires zero entries in the global presence channel.
		// Achievable against a freshly-started localhost dev server with
		// no other tabs open; not achievable against the public demo,
		// where real users and the demo's continuous background traffic
		// keep presence populated. Skip when BASE_URL points at a public
		// host (anything that's not localhost / 127.0.0.1).
		test.skip(
			!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(baseURL ?? ''),
			'alone semantics require localhost dev server (no real-user presence)'
		)
		await page.goto('/demos/auctions')
		// Nothing this test asserts before it types can tell a live page from a
		// server-rendered one: the alone badge shows whenever nobody else is
		// present, the two empty states are what empty lists render, and the
		// button's own label carries the server-rendered bidder count. So the
		// readiness has to be asked for outright. `push-ready` is the page's
		// own marker and means WS open AND the push handler installed, which is
		// the path a listing actually travels; `waitForWS` runs first so a page
		// that never booted reports its connection timeline instead of timing
		// out on a hidden marker.
		await waitForPushReady(page)
		await expect(page.getByTestId('alone-badge')).toBeVisible({ timeout: 5_000 })
		await expect(page.getByTestId('inbox-empty')).toBeVisible()
		await expect(page.getByTestId('active-empty')).toBeVisible()
		await expect(page.getByTestId('list-submit')).toContainText('0 bidders')
		const item = `lot-${RUN}-alone`
		await page.getByTestId('list-item-input').fill(item)
		await page.getByTestId('list-duration-input').fill('3')
		await page.getByTestId('list-submit').click()
		await expect(page.getByTestId('list-result-text')).toHaveText('no-bidders (nobody else online)')
		const recentRow = page.getByTestId('recent-item').filter({ hasText: item })
		await expect(recentRow.getByTestId('recent-status')).toHaveText('no-bidders')
		await expect(recentRow).toContainText('0 bids')
	})

	test('happy path: A lists, B bids, A sees sold to B at the bid price', async ({ browser }) => {
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const recipients = watchRecipientIds(a)
		try {
			for (const page of [a, b]) {
				await skipVisitorCookie(page)
				await page.goto('/demos/auctions')
				await expect(page.getByTestId('temporary-identity')).toBeVisible()
			}

			await waitForPushReady(a, b)
			await waitForBidder(a, recipients, b)

			const sellerName = await a.locator('header strong').textContent()
			const bidderName = await b.locator('header strong').textContent()
			const item = `lot-${RUN}-happy`
			await a.getByTestId('list-item-input').fill(item)
			await a.getByTestId('list-start-input').fill('10')
			await a.getByTestId('list-reserve-input').fill('15')
			await a.getByTestId('list-duration-input').fill('5')
			await a.getByTestId('list-submit').click()

			const bCard = b.getByTestId('inbox-card').filter({ hasText: item })
			await expect(bCard).toBeVisible({ timeout: 8_000 })
			await expect(bCard.getByTestId('inbox-card-seller')).toHaveText(sellerName)
			await expect(bCard.getByTestId('inbox-card-amount')).toHaveAttribute('min', '10')
			await expect(bCard.getByTestId('inbox-card-amount')).toHaveAccessibleName(`Bid amount for ${item} in dollars`)
			await expect(a.getByRole('progressbar', { name: `Time remaining for ${item}` })).toBeVisible()
			await bCard.getByTestId('inbox-card-amount').fill('9')
			await expect(bCard.getByTestId('inbox-card-bid')).toBeDisabled()
			await bCard.getByTestId('inbox-card-amount').fill('42')
			await bCard.getByTestId('inbox-card-bid').click()
			await expect(bCard.getByTestId('inbox-card-submitted')).toContainText('You bid $42')
			await expect(a.getByTestId('recent-item').filter({ hasText: item }).getByTestId('recent-winner'))
				.toHaveText(bidderName, { timeout: 12_000 })

			const result = a.getByTestId('list-result-text')
			await expect(result).toContainText('sold', { timeout: 12_000 })
			await expect(result).toContainText('$42')

			const recentRow = a.getByTestId('recent-item').filter({ hasText: item })
			await expect(recentRow).toBeVisible({ timeout: 5_000 })
			await expect(recentRow.getByTestId('recent-status')).toHaveText('sold')
			await expect(recentRow.getByTestId('recent-price')).toHaveText('$42')

			const bOutcome = bCard.getByTestId('inbox-card-outcome')
			await expect(bOutcome).toContainText('won')
			await expect(bOutcome).toContainText('$42')
			await bCard.getByTestId('inbox-card-dismiss').click()
			await expect(b.getByTestId('inbox-empty')).toBeVisible()
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('three-bidder race: ascending outbids, live waterfall on the seller, highest wins', async ({ browser }) => {
		const [ctxA, ctxB, ctxC, ctxD] = await Promise.all([
			browser.newContext(), browser.newContext(), browser.newContext(), browser.newContext()
		])
		const [a, b, c, d] = await Promise.all([
			ctxA.newPage(), ctxB.newPage(), ctxC.newPage(), ctxD.newPage()
		])
		const recipients = watchRecipientIds(a)
		try {
			await Promise.all([
				a.goto('/demos/auctions'),
				b.goto('/demos/auctions'),
				c.goto('/demos/auctions'),
				d.goto('/demos/auctions')
			])

			await waitForPushReady(a, b, c, d)
			await waitForBidder(a, recipients, b, c, d)

			const item = `lot-${RUN}-race`
			await a.getByTestId('list-item-input').fill(item)
			await a.getByTestId('list-start-input').fill('5')
			await a.getByTestId('list-reserve-input').fill('5')
			await a.getByTestId('list-duration-input').fill('8')
			await a.getByTestId('list-submit').click()

			const bCard = b.getByTestId('inbox-card').filter({ hasText: item })
			const cCard = c.getByTestId('inbox-card').filter({ hasText: item })
			const dCard = d.getByTestId('inbox-card').filter({ hasText: item })
			await expect(bCard).toBeVisible({ timeout: 8_000 })
			await expect(cCard).toBeVisible({ timeout: 8_000 })
			await expect(dCard).toBeVisible({ timeout: 8_000 })

			const sellerActive = a.getByTestId('active-card').filter({ hasText: item })
			await expect(sellerActive).toBeVisible({ timeout: 5_000 })

			// Bid ascending so each click is a valid outbid (the Bid button
			// is gated to amount > current top). After each bid lands, the
			// seller's active card waterfall grows. The third bid is the
			// last one to settle, so Promise.allSettled wraps the auction
			// up immediately after.
			await bCard.getByTestId('inbox-card-amount').fill('20')
			await bCard.getByTestId('inbox-card-bid').click()
			await expect(sellerActive.getByTestId('active-card-bid')).toHaveCount(1, { timeout: 5_000 })
			await expect(sellerActive.getByTestId('active-card-top')).toContainText('$20')

			await dCard.getByTestId('inbox-card-amount').fill('45')
			await dCard.getByTestId('inbox-card-bid').click()
			await expect(sellerActive.getByTestId('active-card-bid')).toHaveCount(2, { timeout: 5_000 })
			await expect(sellerActive.getByTestId('active-card-top')).toContainText('$45')

			await cCard.getByTestId('inbox-card-amount').fill('60')
			await cCard.getByTestId('inbox-card-bid').click()

			const result = a.getByTestId('list-result-text')
			await expect(result).toContainText('sold', { timeout: 15_000 })
			await expect(result).toContainText('$60')

			const recentRow = a.getByTestId('recent-item').filter({ hasText: item })
			await expect(recentRow.getByTestId('recent-price')).toHaveText('$60')
			for (const card of [bCard, cCard, dCard]) {
				await expect(card.getByTestId('inbox-card-outcome')).toBeVisible()
			}
			await expect(cCard.getByTestId('inbox-card-outcome')).toContainText('You won')
			await expect(bCard.getByTestId('inbox-card-outcome')).toContainText('Sold to')
		} finally {
			await ctxA.close()
			await ctxB.close()
			await ctxC.close()
			await ctxD.close()
		}
	})

	test('the slider maximum lists immediately: the answer is the listing, not the outcome', async ({ browser }) => {
		// The top of the duration slider used to be deterministically
		// unusable: collecting bids needs durationSec*1000 plus the push
		// grace, which at the maximum exceeds the RPC's own timeout, so the
		// one value the control itself offers as its ceiling could never
		// succeed - and the band below it was a latency coin flip. The
		// listing now answers the moment the lot is published, the outcome
		// travels the recent stream, and this pins the previously impossible
		// input from the included side: the maximum itself.
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const recipients = watchRecipientIds(a)
		try {
			await a.goto('/demos/auctions')
			await b.goto('/demos/auctions')
			await waitForPushReady(a, b)
			await waitForBidder(a, recipients, b)

			const item = `lot-${RUN}-max-duration`
			await a.getByTestId('list-item-input').fill(item)
			await a.getByTestId('list-start-input').fill('10')
			await a.getByTestId('list-reserve-input').fill('15')
			await a.getByTestId('list-duration-input').fill('30')
			const listedAt = Date.now()
			await a.getByTestId('list-submit').click()

			// The answer must arrive in listing time, not auction time: 5s is
			// generous for a round trip and a sixth of the duration, so a
			// regression to awaiting the run cannot pass this wait.
			await expect(a.getByTestId('list-result-text')).toHaveText('listed - bidding is open', { timeout: 5_000 })
			expect(Date.now() - listedAt, 'the listing must not wait out the auction').toBeLessThan(15_000)

			// The form is free again while the lot runs - listing is a submit,
			// not a thirty-second lease on the page. The button is back to its
			// rest label, and naming a new item re-arms it.
			await expect(a.getByTestId('list-submit')).not.toContainText('Listing...')
			await a.getByTestId('list-item-input').fill(`${item}-next`)
			await expect(a.getByTestId('list-submit')).toBeEnabled()

			// And the lot really is live everywhere it should be: the seller's
			// active rail counts it down and the bidder holds a bid card.
			await expect(a.getByTestId('active-card').filter({ hasText: item })).toBeVisible({ timeout: 5_000 })
			const bCard = b.getByTestId('inbox-card').filter({ hasText: item })
			await expect(bCard).toBeVisible({ timeout: 8_000 })
			// Pass rather than leaving the push to its timeout, so the run's
			// only remaining wait is the listed duration itself. The lot then
			// settles in the background; nothing here waits for it.
			await bCard.getByTestId('inbox-card-pass').click()
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('the bid input renders its value visibly inside a live lot card, in both themes', async ({ browser }) => {
		// Typing into 'your bid' on a live lot showed nothing: the value bound
		// (the button beside it updated), the number was simply invisible -
		// the input sits inside a coloured alert card and inherited a text
		// colour meant for the card, not for its own field. The class is not
		// the claim; the rendered contrast is, so this measures the computed
		// colour against the computed background the glyphs actually paint
		// over, per theme, and asserts the WCAG AA floor for normal text.
		for (const colorScheme of ['light', 'dark']) {
			const ctxA = await browser.newContext({ colorScheme })
			const ctxB = await browser.newContext({ colorScheme })
			const a = await ctxA.newPage()
			const b = await ctxB.newPage()
			const recipients = watchRecipientIds(a)
			try {
				await a.goto('/demos/auctions')
				await b.goto('/demos/auctions')
				await waitForPushReady(a, b)
				await waitForBidder(a, recipients, b)

				const item = `lot-${RUN}-contrast-${colorScheme}`
				await a.getByTestId('list-item-input').fill(item)
				await a.getByTestId('list-duration-input').fill('20')
				await a.getByTestId('list-submit').click()

				const bCard = b.getByTestId('inbox-card').filter({ hasText: item })
				await expect(bCard).toBeVisible({ timeout: 8_000 })
				const input = bCard.getByTestId('inbox-card-amount')
				await input.fill('1000')
				const styles = await input.evaluate((el) => {
					const s = getComputedStyle(el)
					// The background the glyphs paint over: the input's own when
					// it has one, else the first opaque ancestor behind it.
					let bg = s.backgroundColor
					let node = el
					while (/rgba\(\d+, \d+, \d+, 0\)|transparent/.test(bg) && node.parentElement) {
						node = node.parentElement
						bg = getComputedStyle(node).backgroundColor
					}
					return { color: s.color, background: bg }
				})
				const ratio = contrastOfComputed(styles.color, styles.background)
				expect(
					ratio,
					`${colorScheme}: the typed amount renders ${styles.color} on ${styles.background} (${ratio.toFixed(2)}:1), below WCAG AA for normal text`
				).toBeGreaterThanOrEqual(4.5)
				// Pass so the background run settles this push immediately.
				await bCard.getByTestId('inbox-card-pass').click()
			} finally {
				await ctxA.close()
				await ctxB.close()
			}
		}
	})

	test('reserve-not-met: B bids below reserve, A sees no-sale', async ({ browser }) => {
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const recipients = watchRecipientIds(a)
		try {
			await a.goto('/demos/auctions')
			await b.goto('/demos/auctions')

			await waitForPushReady(a, b)
			await waitForBidder(a, recipients, b)

			const item = `lot-${RUN}-noreserve`
			await a.getByTestId('list-item-input').fill(item)
			await a.getByTestId('list-start-input').fill('10')
			await a.getByTestId('list-reserve-input').fill('500')
			await a.getByTestId('list-duration-input').fill('4')
			await a.getByTestId('list-submit').click()

			const bCard = b.getByTestId('inbox-card').filter({ hasText: item })
			await expect(bCard).toBeVisible({ timeout: 8_000 })
			await bCard.getByTestId('inbox-card-amount').fill('15')
			await bCard.getByTestId('inbox-card-bid').click()

			const result = a.getByTestId('list-result-text')
			await expect(result).toHaveText('no-sale (reserve not met)', { timeout: 10_000 })

			const recentRow = a.getByTestId('recent-item').filter({ hasText: item })
			await expect(recentRow.getByTestId('recent-status')).toHaveText('no-sale')
			await expect(bCard.getByTestId('inbox-card-outcome')).toHaveText('No-sale (reserve not met).')
			await bCard.getByTestId('inbox-card-dismiss').click()
			await expect(b.getByTestId('inbox-empty')).toBeVisible()
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('pass resolves the push without a bid, settles no-sale, and can be dismissed', async ({ browser }) => {
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const recipients = watchRecipientIds(a)
		try {
			await Promise.all([a.goto('/demos/auctions'), b.goto('/demos/auctions')])
			await waitForPushReady(a, b)
			await waitForBidder(a, recipients, b)
			const item = `lot-${RUN}-pass`
			await a.getByTestId('list-item-input').fill(item)
			await a.getByTestId('list-start-input').fill('10')
			await a.getByTestId('list-reserve-input').fill('15')
			await a.getByTestId('list-duration-input').fill('3')
			await a.getByTestId('list-submit').click()
			const card = b.getByTestId('inbox-card').filter({ hasText: item })
			await expect(card).toBeVisible({ timeout: 8_000 })
			await card.getByTestId('inbox-card-pass').click()
			await expect(card).toContainText('Passed. Watching the race')
			await expect(a.getByTestId('list-result-text')).toHaveText('no-sale (no bids received)', { timeout: 10_000 })
			await expect(card.getByTestId('inbox-card-outcome')).toHaveText('No sale. No bids were received.')
			await card.getByTestId('inbox-card-dismiss').click()
			await expect(b.getByTestId('inbox-empty')).toBeVisible()
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})

	test('timeout: B never replies, A sees no-sale after the deadline', async ({ browser }) => {
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const recipients = watchRecipientIds(a)
		try {
			await a.goto('/demos/auctions')
			await b.goto('/demos/auctions')

			await waitForPushReady(a, b)
			await waitForBidder(a, recipients, b)

			const item = `lot-${RUN}-timeout`
			await a.getByTestId('list-item-input').fill(item)
			await a.getByTestId('list-start-input').fill('10')
			await a.getByTestId('list-reserve-input').fill('15')
			await a.getByTestId('list-duration-input').fill('3')
			await a.getByTestId('list-submit').click()

			// B's card lands but they don't click anything.
			const bCard = b.getByTestId('inbox-card').filter({ hasText: item })
			await expect(bCard).toBeVisible({ timeout: 8_000 })

			// After ~5s the server's push deadline plus grace fires no-sale.
			const result = a.getByTestId('list-result-text')
			await expect(result).toHaveText('no-sale (no bids received)', { timeout: 12_000 })
			await expect(a.getByTestId('list-unanswered')).toHaveText('1 invitation went unanswered.')

			const recentRow = a.getByTestId('recent-item').filter({ hasText: item })
			await expect(recentRow.getByTestId('recent-status')).toHaveText('no-sale')
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('primary controls meet the 44px floor on a coarse-pointer rung', async ({ browser }) => {
		const { context, page } = await openTouchPage(browser)
		try {
			await page.goto('/demos/auctions')
			await expectTouchTarget(page.getByTestId('list-item-input'), { minWidth: 0 })
			await expectTouchTarget(page.getByTestId('list-start-input'), { minWidth: 0 })
			await expectTouchTarget(page.getByTestId('list-reserve-input'), { minWidth: 0 })
			await expectTouchTarget(page.getByTestId('list-duration-input'), { minWidth: 0 })
			await expectTouchTarget(page.getByTestId('list-submit'))
		} finally {
			await context.close()
		}
	})
})

async function openBid(seller, bidder, item, duration) {
	const recipients = watchRecipientIds(seller)
	await Promise.all([seller.goto('/demos/auctions'), bidder.goto('/demos/auctions')])
	await waitForPushReady(seller, bidder)
	await waitForBidder(seller, recipients, bidder)
	const submit = seller.getByTestId('list-submit')
	await expect(submit).toHaveText('List lot (1 bidder)', { timeout: 8_000 })
	await seller.getByTestId('list-item-input').fill(item)
	await seller.getByTestId('list-duration-input').fill(String(duration))
	await submit.click()
	const card = bidder.getByTestId('inbox-card').filter({ hasText: item })
	await expect(card).toBeVisible()
	await expect(seller.getByTestId('active-card').filter({ hasText: item })).toContainText('1 bidder')
	return card
}

test('a refused roster keeps listing disabled until the same connection gets a fresh list', async ({ page }) => {
	const requests = await refuseRpc(page, 'gallery/recipients', { retryAfter: 3000 })
	await page.goto('/demos/auctions')
	await waitForPushReady(page)
	await page.getByTestId('list-item-input').fill('Clock')
	await expect(page.getByTestId('list-hint')).toHaveText('Bidder list unavailable.')
	await expect(page.getByTestId('alone-badge')).toHaveCount(0)
	await expect(page.getByTestId('list-submit')).toBeDisabled()
	await expect(page.getByTestId('list-submit')).toBeEnabled({ timeout: 10_000 })
	expect(requests.attempts).toBe(2)
	expect(requests.connections).toBe(1)
	expect(requests.at[1] - requests.at[0]).toBeGreaterThanOrEqual(3000)
})

for (const feed of ['activeAuctions', 'recentResults']) {
	test(`a bidder sees the confirmed bid and outcome after a refused ${feed} subscription`, async ({ browser, page }) => {
		const bidder = await browser.newPage()
		try {
			const refused = await refuseRpc(bidder, 'demos/auctions/' + feed, { retryAfter: 1500 })
			const item = feed + '-' + RUN
			const card = await openBid(page, bidder, item, 6)
			await card.getByTestId('inbox-card-amount').fill('25')
			await card.getByTestId('inbox-card-bid').click()
			await expect(card.getByTestId('inbox-card-submitted')).toContainText('You bid $25')
			await expect(card.getByTestId('inbox-card-outcome')).toContainText('You won', { timeout: 10_000 })
			expect(refused.attempts).toBe(2)
			expect(refused.connections).toBe(1)
			expect(refused.at[1] - refused.at[0]).toBeGreaterThanOrEqual(1500)
		} finally {
			await bidder.close()
		}
	})
}

test('a missing bidder profile still lets the other bidder receive and win the lot', async ({ browser, page }) => {
	const url = process.env.REDIS_URL
	const isolated = url && new URL(url).hostname === '127.0.0.1' &&
		/^srd-test-redis-\d+-\d+$/.test(process.env.TEST_REDIS_CONTAINER ?? '')
	test.skip(!isolated, 'a disappearing profile requires the disposable loopback Redis')
	const bidder = await browser.newPage()
	const redis = createRedisClient({ url, autoShutdown: false })
	const worker = createGalleryPresence({ redis, countBoard: async () => 0 })
	const previous = { id: crypto.randomUUID(), name: 'Previous bidder', color: '#334455' }
	try {
		worker.open({ getUserData: () => previous })
		await worker.initial('online')
		const recipients = watchRecipientIds(page)
		await Promise.all([page.goto('/demos/auctions'), bidder.goto('/demos/auctions')])
		await waitForPushReady(page, bidder)
		await waitForBidder(page, recipients, bidder)
		const submit = page.getByTestId('list-submit')
		await expect(submit).toHaveText('List lot (2 bidders)')
		expect(recipients.has(previous.id)).toBe(true)
		const item = 'departure-' + RUN
		await page.getByTestId('list-item-input').fill(item)
		await page.getByTestId('list-duration-input').fill('5')
		// Keep the lease in the index so selection sees both IDs, exactly
		// as when the first bidder leaves between selection and MGET.
		expect(await redis.redis.del(redis.key('gallery:{presence}:profile:' + previous.id))).toBe(1)
		await submit.click()
		await expect(page.getByTestId('list-roster-change')).toContainText('1 invitation')
		const card = bidder.getByTestId('inbox-card').filter({ hasText: item })
		await card.getByTestId('inbox-card-amount').fill('25')
		await card.getByTestId('inbox-card-bid').click()
		await expect(card.getByTestId('inbox-card-outcome')).toContainText('You won', { timeout: 10_000 })
		await expect(page.getByTestId('list-result-text')).toContainText('for $25')
	} finally {
		await bidder.close()
		await worker.stop()
		await redis.quit()
	}
})

test('a bidder replaced during listing receives the invitation despite an unchanged count', async ({ browser, page }) => {
	const previous = await browser.newPage()
	const replacement = await browser.newPage()
	const originalIds = watchRecipientIds(previous)
	const currentIds = watchRecipientIds(replacement)
	let request = ''
	let release
	try {
		// Hold only the listing RPC. The seller's payload must still contain
		// the original ID when the server chooses whom to invite.
		await page.routeWebSocket(/\/ws(\?|$)/, socket => {
			const server = socket.connectToServer()
			socket.onMessage(frame => {
				if (typeof frame === 'string' && frame.includes('demos/auctions/createAuction')) {
					request = frame
					release = () => server.send(frame)
				} else server.send(frame)
			})
		})
		await Promise.all([page.goto('/demos/auctions'), previous.goto('/demos/auctions')])
		await waitForPushReady(page, previous)
		await waitForBidder(previous, originalIds, page)
		const previousId = await previous.getByTestId('my-id').getAttribute('data-user-id')
		const item = 'replacement-' + RUN
		const submit = page.getByTestId('list-submit')
		await expect(submit).toHaveText('List lot (1 bidder)')
		await page.getByTestId('list-item-input').fill(item)
		await page.getByTestId('list-duration-input').fill('5')
		await submit.click()
		await expect.poll(() => request).toContain(previousId)
		await previous.close()
		await replacement.goto('/demos/auctions')
		await waitForPushReady(replacement)
		await waitForBidder(replacement, currentIds, page)
		await expect(replacement.getByTestId('list-submit')).toHaveText('List lot (1 bidder)')
		const replacementId = await replacement.getByTestId('my-id').getAttribute('data-user-id')
		expect(currentIds.has(previousId)).toBe(false)
		expect(currentIds.has(replacementId)).toBe(true)
		expect(request).not.toContain(replacementId)
		release()
		await expect(page.getByTestId('list-roster-change')).toContainText('1 invitation')
		await expect(page.getByTestId('active-card').filter({ hasText: item })).toContainText('1 bidder')
		const card = replacement.getByTestId('inbox-card').filter({ hasText: item })
		await expect(card).toBeVisible()
		await card.getByTestId('inbox-card-amount').fill('25')
		await card.getByTestId('inbox-card-bid').click()
		await expect(card.getByTestId('inbox-card-submitted')).toContainText('You bid $25')
		await expect(page.getByTestId('list-result-text')).toContainText('for $25', { timeout: 10_000 })
		await expect(card.getByTestId('inbox-card-outcome')).toContainText('You won')
	} finally {
		await Promise.allSettled([previous.close(), replacement.close()])
	}
})

test('reconnecting cannot revive a bid request from the old socket', async ({ browser, page }) => {
	const bidder = await browser.newPage()
	try {
		let disconnect
		let opened = 0
		await bidder.routeWebSocket(/\/ws(\?|$)/, socket => {
			const server = socket.connectToServer()
			opened++
			disconnect = () => Promise.all([socket.close(), server.close()])
		})
		const card = await openBid(page, bidder, 'reconnect-' + RUN, 10)
		await expect(card.getByTestId('inbox-card-bid')).toBeEnabled()
		await disconnect()
		await expect.poll(() => opened).toBeGreaterThan(1)
		await waitForPushReady(bidder)
		await expect(card).toContainText('Connection changed', { timeout: 1500 })
		await expect(card.getByTestId('inbox-card-bid')).toHaveCount(0)
	} finally {
		await bidder.close()
	}
})

test('a dropped reply is never confirmed, even if the bidder clock is slow', async ({ browser, page }) => {
	const bidder = await browser.newPage()
	try {
		let dropped = false
		await bidder.clock.install({ time: Date.now() - 60_000 })
		await bidder.routeWebSocket(/\/ws(\?|$)/, socket => {
			const server = socket.connectToServer()
			socket.onMessage(frame => {
				if (String(frame).includes('"type":"reply"') && String(frame).includes('"amount":25')) {
					dropped = true
					return
				}
				server.send(frame)
			})
		})
		const card = await openBid(page, bidder, 'dropped-' + RUN, 4)
		expect.soft(await card.getByTestId('inbox-card-countdown').textContent()).toMatch(/^[1-4]s left$/)
		await card.getByTestId('inbox-card-amount').fill('25')
		await card.getByTestId('inbox-card-bid').click()
		await expect.poll(() => dropped).toBe(true)
		await expect.soft(card).toContainText('Waiting for the server', { timeout: 1000 })
		await expect.soft(card.getByTestId('inbox-card-submitted')).toHaveCount(0, { timeout: 500 })
		await expect(card.getByTestId('inbox-card-outcome')).toHaveText('Your $25 bid did not reach the server.', { timeout: 10_000 })
		await expect(page.getByTestId('list-result-text')).toHaveText('no-sale (no bids received)')
	} finally {
		await bidder.close()
	}
})
