import { test, expect } from '@playwright/test'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { setSessionTenant } from './tenants-helpers.js'
import { envelopes } from './visitor-sockets.js'

const RUN = `cluster-${Date.now()}`
const INSTANCE_A = assertSafeE2ETarget(process.env.BASE_URL || 'http://localhost:3091').href.replace(/\/$/, '')
const INSTANCE_B = assertSafeE2ETarget(process.env.INSTANCE_B || 'http://localhost:3092').href.replace(/\/$/, '')

test.skip(!process.env.INSTANCE_B, 'auctions cluster coverage requires two explicit replica targets')
test.describe.configure({ mode: 'serial' })

async function openAt(page, origin) {
	await page.goto(`${origin}/demos/auctions`)
	await expect(page.getByTestId('push-ready')).toBeAttached({ timeout: 10_000 })
}

function watchRecipientIds(seller) {
	const ids = new Set()
	seller.on('websocket', socket => {
		socket.on('framereceived', ({ payload }) => {
			for (const frame of envelopes([payload])) {
				const updates = frame?.topic === '__rpc'
					? (frame.event === '__batch' ? frame.data.batch : [frame.data])
					: [frame]
				for (const update of updates) {
					if (update?.topic?.split('/').at(-1) !== 'gallery:recipients' || !Array.isArray(update.data)) continue
					ids.clear()
					for (const profile of update.data) ids.add(profile.id)
				}
			}
		})
	})
	return ids
}

async function waitForBidder(seller, recipients, bidder) {
	const id = await bidder.getByTestId('my-id').getAttribute('data-user-id')
	expect(id).toBeTruthy()
	// A recently disconnected visitor can keep the button count positive
	// before the new bidder appears in this seller's recipient snapshot.
	await expect.poll(() => recipients.has(id), { timeout: 10_000 }).toBe(true)
	await expect.poll(
		async () => (await seller.getByTestId('list-submit').textContent()) ?? '',
		{ timeout: 10_000 }
	).toMatch(/[1-9]\d* bidder/)
}

async function list(seller, item, { reserve = 15, duration = 3 } = {}) {
	await seller.getByTestId('list-item-input').fill(item)
	await seller.getByTestId('list-start-input').fill('10')
	await seller.getByTestId('list-reserve-input').fill(String(reserve))
	await seller.getByTestId('list-duration-input').fill(String(duration))
	await seller.getByTestId('list-submit').click()
}

test.describe('cluster: /demos/auctions', () => {
	test('a bid pushed across replica and tenant boundaries updates both waterfalls and settles', async ({ browser }) => {
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const recipients = watchRecipientIds(a)
		try {
			await Promise.all([setSessionTenant(a, 'acme'), setSessionTenant(b, 'globex')])
			await Promise.all([openAt(a, INSTANCE_A), openAt(b, INSTANCE_B)])
			await waitForBidder(a, recipients, b)
			const item = `lot-${RUN}-sold`
			await list(a, item, { duration: 8 })
			const card = b.getByTestId('inbox-card').filter({ hasText: item })
			await expect(card).toBeVisible({ timeout: 8_000 })
			await card.getByTestId('inbox-card-amount').fill('42')
			await card.getByTestId('inbox-card-bid').click()
			await Promise.all([a, b].map(async (page) => {
				const active = page.getByTestId('active-card').filter({ hasText: item })
				await expect(active.getByTestId('active-card-top')).toHaveText('$42')
				await expect(active.getByTestId('active-card-bid')).toHaveCount(1)
			}))
			for (const page of [a, b]) {
				const recent = page.getByTestId('recent-item').filter({ hasText: item })
				await expect(recent.getByTestId('recent-status')).toHaveText('sold', { timeout: 15_000 })
				await expect(recent.getByTestId('recent-price')).toHaveText('$42')
				await expect(page.getByTestId('active-card').filter({ hasText: item })).toHaveCount(0)
			}
			await expect(card.getByTestId('inbox-card-outcome')).toContainText('You won')
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})

	test('a pass returned from replica B settles no-sale on both replicas', async ({ browser }) => {
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const recipients = watchRecipientIds(a)
		try {
			await Promise.all([openAt(a, INSTANCE_A), openAt(b, INSTANCE_B)])
			await waitForBidder(a, recipients, b)
			const item = `lot-${RUN}-pass`
			await list(a, item)
			const card = b.getByTestId('inbox-card').filter({ hasText: item })
			await expect(card).toBeVisible({ timeout: 8_000 })
			await card.getByTestId('inbox-card-pass').click()
			await expect(card).toContainText('Passed. Watching the race')
			for (const page of [a, b]) {
				const recent = page.getByTestId('recent-item').filter({ hasText: item })
				await expect(recent.getByTestId('recent-status')).toHaveText('no-sale', { timeout: 10_000 })
				await expect(recent).toContainText('0 bids')
			}
			await expect(card.getByTestId('inbox-card-outcome')).toHaveText('No sale. No bids were received.')
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})
	test('one seller sees the same three-slot limit on both replicas and can list after settlement', async ({ browser }) => {
		const seller = await browser.newContext()
		const bidder = await browser.newContext()
		try {
			const a = await seller.newPage()
			const b = await seller.newPage()
			const watcher = await bidder.newPage()
			const recipientsA = watchRecipientIds(a)
			const recipientsB = watchRecipientIds(b)
			await openAt(a, INSTANCE_A)
			await Promise.all([openAt(b, INSTANCE_B), openAt(watcher, INSTANCE_B)])
			await Promise.all([waitForBidder(a, recipientsA, watcher), waitForBidder(b, recipientsB, watcher)])
			const label = 'cap-' + RUN
			for (const [i, page] of [a, b, a].entries()) {
				const name = label + '-' + i
				await list(page, name, { duration: i === 0 ? 8 : 20 })
				for (const view of [a, b]) await expect(view.getByTestId('active-card').filter({ hasText: name })).toBeVisible()
			}
			for (const view of [a, b]) {
				await view.getByTestId('list-item-input').fill(label + '-next')
				await expect(view.getByTestId('list-submit')).toBeDisabled()
				await expect(view.getByText(/at the 3-lot limit/)).toBeVisible()
			}
			await expect(b.getByTestId('recent-item').filter({ hasText: label + '-0' })).toBeVisible({ timeout: 15_000 })
			await expect(b.getByTestId('list-submit')).toBeEnabled()
			await list(b, label + '-next', { duration: 3 })
			await expect(a.getByTestId('active-card').filter({ hasText: label + '-next' })).toBeVisible()
		} finally { await Promise.allSettled([seller.close(), bidder.close()]) }
	})

})
