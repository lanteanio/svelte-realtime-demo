import { test, expect } from '@playwright/test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { NOTIFICATION_ACTIVITY_KEY } from '../../src/lib/server/notification-queue.js'
import { expectTouchTarget, openTouchPage, refuseRpc, waitForWS } from './helpers.js'
import { skipVisitorCookie } from './visitor-demo-helpers.js'

// Exhaustive human-like coverage for /demos/notifications - live.push
// request/reply, a global scheduled queue drained by a 6-field live.cron,
// and a capped activity log. Drives every interactive element (recipient
// select, schedule slider, text input, send, the two inbox ack buttons,
// scheduled cancel) and asserts REAL outcomes: the SEND AWAITS the
// recipient's reply (in-flight "Sending..." with no premature outcome),
// the exact outcome per reply (delivered / dismissed), the 8s push
// timeout branch, the scheduled-queue stream fanning out to both tabs
// with a live countdown, the cron draining it into the recipient's inbox,
// cancel before fire, and the activity log recording each kind. The
// "alone" state (recipient select disabled) lives in the isolated
// project. Cross-replica behaviour (registry-routed push + cluster
// -singleton cron) lives in the .cluster.spec.js sibling.
//
// The scheduled queue and activity log are GLOBAL shared Redis state, so
// every test tags its message with a unique RUN token and filters by it
// (workers=1 serial; per-tier FLUSHDB gives a clean start).

const RUN = `e2e-${Date.now()}`

async function open(page) {
	await page.goto('/demos/notifications')
	await waitForWS(page)
}

/**
 * Read the page's `data-testid="my-id"` element and return the full user
 * id from its `data-user-id` attribute. The page renders only the first 8
 * chars visually; the full id is needed to selectOption(bId) deterministically
 * against the recipient dropdown - relying on the pre-selected first option is
 * flaky when other identities (parallel contexts) also sit in global presence.
 */
async function getMyId(page) {
	return await page.getByTestId('my-id').getAttribute('data-user-id')
}

/**
 * A picks B explicitly from A's recipient dropdown. Waits for B's option to
 * appear (presence fan-out is async) before selecting, so the test does not
 * race the option-list render.
 */
async function selectRecipient(a, bId) {
	const option = a.getByTestId(`recipient-option-${bId}`)
	await expect(option).toBeAttached({ timeout: 10_000 })
	await a.getByTestId('recipient-select').selectOption(bId)
}

test.describe('/demos/notifications', () => {
	test('receipts from one scheduler tick keep their live order after reload', async ({ page, browser }) => {
		const url = process.env.REDIS_URL
		const isolated = url && new URL(url).hostname === '127.0.0.1' &&
			/^srd-test-redis-\d+-\d+$/.test(process.env.TEST_REDIS_CONTAINER ?? '')
		test.skip(!isolated, 'synchronizing deadlines requires the disposable loopback Redis')
		const { redis } = createRedisClient({ url, autoShutdown: false })
		const recipient = await browser.newContext()
		try {
			await open(page)
			const inbox = await recipient.newPage()
			await open(inbox)
			await selectRecipient(page, await getMyId(inbox))
			await page.getByTestId('schedule-input').fill('30')
			const prefix = `batch-${RUN}-`
			const ids = []
			for (const suffix of ['first', 'second']) {
				const message = prefix + suffix
				await page.getByTestId('text-input').fill(message)
				await page.getByTestId('send-button').click()
				const cancel = page.getByTestId('scheduled-item').filter({ hasText: message }).getByRole('button')
				await expect(cancel).toBeVisible()
				ids.push((await cancel.getAttribute('data-testid')).slice('scheduled-cancel-'.length))
			}
			// Make both existing entries due in the same Redis command. The real
			// scheduler, delivery, activity stream and snapshot loader run normally.
			expect(await redis.zadd('demos:notifications:scheduled:due', 'XX', 'CH', 0, ids[0], 0, ids[1])).toBe(2)
			const fired = page.getByTestId('activity-item').filter({ hasText: prefix })
				.filter({ has: page.getByTestId('activity-kind').filter({ hasText: /^fired$/ }) })
			await expect(fired).toHaveCount(2)
			const retained = (await redis.lrange(NOTIFICATION_ACTIVITY_KEY, 0, -1)).map(raw => JSON.parse(raw))
				.filter(row => row.kind === 'fired' && ids.includes(row.pushId))
			expect(retained).toHaveLength(2)
			expect(retained[0].ts).toBe(retained[1].ts)
			const order = retained.map(row => row.text)
			await expect(fired).toContainText(order)
			await page.reload()
			await waitForWS(page)
			await expect(fired).toContainText(order)
		} finally {
			await recipient.close()
			await redis.quit()
		}
	})

	// The worker chip and the delivery badge report two DIFFERENT pieces of
	// cluster machinery, and the note credited the wrong one: it said that a
	// schedule and its fire landing on different workers was the connection
	// registry at work. It is not. That is the cluster-shared queue and the
	// leader-gated cron distributing a job; the registry's job is reaching a
	// recipient's socket wherever it is connected. Teaching the registry
	// through an unrelated mechanism leaves the visitor with a confident
	// wrong model, which is worse than showing nothing at all - so the
	// attribution is pinned rather than left to prose.
	test('the activity note credits each cluster mechanism to the evidence that actually shows it', async ({ page }) => {
		await open(page)
		const note = page.getByTestId('activity-wiring-note')
		// Differing worker ids belong to the queue and the cron.
		await expect(note).toContainText('cluster-shared queue')
		await expect(note).toContainText('leader-gated cron')
		// The registry's evidence is the delivery badge, named by its labels.
		await expect(note).toContainText('relayed via cluster')
		await expect(note).toContainText('same instance')
		// And it must not go back to crediting the worker ids for the hop.
		await expect(note).not.toContainText(/ids\s+is\s+the\s+cluster\s+connection\s+registry/i)
	})

	test('alone on the page: recipient dropdown shows the no-users state and Send is disabled', async ({ page, baseURL }) => {
		// "Alone" requires zero entries in the global presence channel.
		// Achievable against a freshly-started localhost dev server with no
		// other tabs open; not achievable against the public demo, where real
		// users and continuous background traffic keep presence populated.
		test.skip(
			!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(baseURL ?? ''),
			'alone semantics require localhost dev server (no real-user presence)'
		)
		await open(page)
		// Single context = no other users in global presence.
		await expect(page.getByTestId('inbox-empty')).toBeVisible({ timeout: 5_000 })
		// Recipient select is disabled and shows the no-users placeholder.
		await expect(page.getByTestId('recipient-select')).toHaveAttribute('data-status', 'connected')
		await expect(page.getByTestId('recipient-select')).toBeDisabled()
		await expect(page.getByTestId('recipient-select')).toContainText('No other users online')
		// Send is disabled: no recipient and no text.
		await expect(page.getByTestId('send-button')).toBeDisabled()
		// The queue starts empty.
		await expect(page.getByTestId('scheduled-empty')).toBeVisible()

		// On a fresh database this instructional copy is most of the page's
		// content and the visitor's only in-place guidance, so it has to be
		// READABLE and not merely present. toBeVisible() passes identically at
		// an opacity of 0.4, so assert the computed value:
		// the class is not the claim, the rendered contrast is.
		for (const id of ['inbox-empty', 'scheduled-empty', 'activity-empty']) {
			const opacity = await page.getByTestId(id)
				.evaluate((el) => parseFloat(getComputedStyle(el).opacity))
			expect(
				opacity,
				`${id} renders at ${opacity} opacity, which is the faint state this fix removed`
			).toBeGreaterThanOrEqual(0.6)
		}
	})

	for (const code of ['SERVICE_UNAVAILABLE', 'RATE_LIMITED']) {
		test(`recipient list recovers from ${code} without showing an empty room`, async ({ page, browser }) => {
			const peer = await browser.newPage()
			try {
				await open(peer)
				const peerId = await getMyId(peer)
				const refused = await refuseRpc(page, 'gallery/recipients', { code, retryAfter: 1500 })
				await open(page)
				const select = page.getByTestId('recipient-select')
				await expect(select).toHaveText('Recipient list unavailable')
				await expect(select).toBeDisabled()
				await page.getByTestId('text-input').fill('Can you see this?')
				await expect(page.getByTestId('send-button')).toBeDisabled()
				await selectRecipient(page, peerId)
				await expect(select).toHaveAttribute('data-status', 'connected')
				await expect(page.getByTestId('send-button')).toBeEnabled()
				expect(refused.attempts).toBe(2)
				expect(refused.at[1] - refused.at[0]).toBeGreaterThanOrEqual(1500)
				expect(refused.connections).toBe(1)
			} finally {
				await peer.close()
			}
		})
	}

	test('a refused identity confirmation recovers on the same socket after its cooldown', async ({ page }) => {
		const attempts = []
		let connections = 0
		await page.routeWebSocket(/\/ws(\?|$)/, socket => {
			connections++
			const server = socket.connectToServer()
			socket.onMessage(payload => {
				if (typeof payload !== 'string') return server.send(payload)
				const message = JSON.parse(payload)
				const requests = message.batch ?? [message]
				const identity = requests.find(item => item.rpc === 'visitor/myIdentity')
				if (!identity) return server.send(payload)
				attempts.push(Date.now())
				if (attempts.length > 2) return server.send(payload)
				const rest = requests.filter(item => item !== identity)
				if (rest.length) server.send(JSON.stringify({ ...message, batch: rest }))
				socket.send(JSON.stringify({ topic: '__rpc', event: identity.id, data: {
					id: identity.id, ok: false, code: 'SERVICE_UNAVAILABLE', error: 'Admission unavailable', retryAfter: 1500
				} }))
			})
		})
		await open(page)
		await expect(page.getByTestId('my-id')).toBeVisible({ timeout: 10_000 })
		expect(attempts).toHaveLength(3)
		expect(attempts[1] - attempts[0]).toBeGreaterThanOrEqual(1500)
		expect(attempts[2] - attempts[1]).toBeGreaterThanOrEqual(1500)
		expect(connections).toBe(1)
	})

	test('a spent request budget delays identity confirmation only until it refills', async ({ browser }) => {
		const refusedContext = await browser.newContext()
		const peerContext = await browser.newContext()
		try {
			const page = await refusedContext.newPage()
			const peer = await peerContext.newPage()
			const refused = await refuseRpc(page, 'visitor/myIdentity', { code: 'RATE_LIMITED', retryAfter: 1500 })
			await open(peer)
			await open(page)
			await expect(page.getByTestId('my-id')).toBeVisible({ timeout: 10_000 })
			const peerId = await getMyId(peer)
			await expect(page.getByTestId(`recipient-option-${peerId}`)).toBeAttached({ timeout: 10_000 })
			expect(refused.attempts).toBe(2)
			expect(refused.at[1] - refused.at[0]).toBeGreaterThanOrEqual(1500)
			expect(refused.connections).toBe(1)
		} finally {
			await Promise.allSettled([refusedContext.close(), peerContext.close()])
		}
	})

	test('an identity confirmation that timed out is asked again with a growing backoff', async ({ page }) => {
		const refused = await refuseRpc(page, 'visitor/myIdentity', { code: 'TIMEOUT', times: 2 })
		await open(page)
		await expect(page.getByTestId('my-id')).toBeVisible({ timeout: 15_000 })
		expect(refused.attempts).toBe(3)
		expect(refused.at[1] - refused.at[0]).toBeGreaterThanOrEqual(1000)
		expect(refused.at[2] - refused.at[1]).toBeGreaterThanOrEqual(2000)
		expect(refused.connections).toBe(1)
	})

	test('temporary visitors see each other by name and cannot select themselves', async ({ browser }) => {
		const senderContext = await browser.newContext()
		const recipientContext = await browser.newContext()
		try {
			const sender = await senderContext.newPage()
			const recipient = await recipientContext.newPage()
			for (const page of [sender, recipient]) {
				await skipVisitorCookie(page)
				await open(page)
				await expect(page.getByTestId('temporary-identity')).toBeVisible()
			}
			const senderId = await getMyId(sender)
			const recipientId = await getMyId(recipient)
			const senderName = await sender.locator('header strong').textContent()
			const recipientName = await recipient.locator('header strong').textContent()
			await expect(sender.getByTestId(`recipient-option-${recipientId}`)).toHaveText(recipientName)
			await expect(recipient.getByTestId(`recipient-option-${senderId}`)).toHaveText(senderName)
			await expect(sender.getByTestId(`recipient-option-${senderId}`)).toHaveCount(0)
			await expect(recipient.getByTestId(`recipient-option-${recipientId}`)).toHaveCount(0)
			await selectRecipient(sender, recipientId)
			await sender.getByTestId('text-input').fill('From the temporary visitor')
			await sender.getByTestId('send-button').click()
			const card = recipient.getByTestId('inbox-card').filter({ hasText: 'From the temporary visitor' })
			await expect(card.getByTestId('inbox-card-from')).toHaveText(senderName)
			await card.getByTestId('inbox-ack-ok').click()
		} finally {
			await Promise.allSettled([senderContext.close(), recipientContext.close()])
		}
	})

	test('send controls gate on recipient presence, message text, and the schedule slider', async ({ browser }) => {
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await open(a)
			await open(b)
			const aId = await getMyId(a)
			const bId = await getMyId(b)
			await selectRecipient(a, bId)

			// You are never your own recipient (the list filters out self).
			await expect(a.getByTestId(`recipient-option-${aId}`)).toHaveCount(0)

			// A recipient exists but there is no text yet -> Send stays disabled.
			await expect(a.getByTestId('text-input')).toHaveValue('')
			await expect(a.getByTestId('send-button')).toBeDisabled()

			// Real text enables it; at schedule 0 the button reads "Send".
			await a.getByTestId('text-input').fill(`gate-${RUN}`)
			await expect(a.getByTestId('send-button')).toBeEnabled()
			await expect(a.getByTestId('send-button')).toHaveText('Send')

			// Whitespace-only text re-disables it (the client pre-empts the
			// server's `text required` VALIDATION).
			await a.getByTestId('text-input').fill('   ')
			await expect(a.getByTestId('send-button')).toBeDisabled()

			// Back to real text, then the slider flips the button into schedule
			// mode and back - the label tracks the slider value live.
			await a.getByTestId('text-input').fill(`gate-${RUN}`)
			await expect(a.getByTestId('send-button')).toBeEnabled()
			await a.getByTestId('schedule-input').fill('5')
			await expect(a.getByTestId('send-button')).toHaveText('Schedule (5s)')
			// The slider states its domain before anyone drags to find it,
			// and the message field is labeled like its two siblings.
			await expect(a.getByText('Schedule (5s of 30s max)')).toBeVisible()
			await expect(a.locator('label', { has: a.getByTestId('text-input') }).locator('span').first()).toHaveText('Message')
			await a.getByTestId('schedule-input').fill('0')
			await expect(a.getByTestId('send-button')).toHaveText('Send')

			// Clearing the text disables Send again even with a valid recipient.
			await a.getByTestId('text-input').fill('')
			await expect(a.getByTestId('send-button')).toBeDisabled()
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('happy path: the send awaits B\'s reply; Got it -> delivered, card clears, activity logs it', async ({ browser }) => {
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await open(a)
			await open(b)
			const bId = await getMyId(b)
			await selectRecipient(a, bId)

			const text = `hi-${RUN}-happy`
			await a.getByTestId('text-input').fill(text)
			await a.getByTestId('send-button').click()

			// The card lands in B's inbox with the exact text...
			const inboxCard = b.getByTestId('inbox-card').filter({ hasText: text })
			await expect(inboxCard).toBeVisible({ timeout: 8_000 })
			await expect(inboxCard.getByTestId('inbox-card-text')).toHaveText(text)

			// ...and the send is genuinely AWAITING B's reply: A's button is
			// stuck on "Sending..." and no outcome banner has appeared yet.
			// (Not optimistic - the outcome is the server-returned reply value.)
			await expect(a.getByTestId('send-button')).toHaveText('Sending...')
			await expect(a.getByTestId('text-input')).toHaveValue('')
			await expect(a.getByTestId('outcome')).toHaveCount(0)
			// The wait announces itself and counts the reply window down.
			await expect(a.getByTestId('push-wait')).toContainText('waiting for')
			await expect(a.getByTestId('push-wait')).toContainText('s left')

			// B clicks Got it; the reply value travels back as A's outcome.
			await inboxCard.getByTestId('inbox-ack-ok').click()
			await expect(a.getByTestId('outcome-kind')).toHaveText('delivered', { timeout: 8_000 })
			await expect(a.getByTestId('outcome')).toContainText('replied "Got it"')
			await expect(a.getByTestId('push-wait')).toHaveCount(0)
			// The activity entry names the worker that handled it - the
			// cluster-wiring surface this page was missing.
			// /^on \S+$/ proves only that a chip exists - a literal placeholder
			// satisfies it while surfacing nothing about the cluster.
			// Instance ids are hex (the same identity
			// cluster-cron and ops render), so require that shape instead.
			await expect(a.getByTestId('activity-item').filter({ hasText: text }).first().getByTestId('activity-instance')).toHaveText(/^on [0-9a-f]{6,}$/i, { timeout: 8_000 })

			// The worker id says which instance HANDLED the send; it cannot say
			// whether the push crossed instances to reach the recipient, which
			// is the registry's actual job and the thing the page could not
			// show. Both tabs are on one instance here, so `local` is the
			// truth and asserting it is a real check rather than a placeholder:
			// a badge hardcoded to 'relayed via cluster' fails right here, and
			// the cluster tier asserts the opposite value on the path that
			// genuinely relays.
			const via = a.getByTestId('activity-item').filter({ hasText: text }).first().getByTestId('activity-via')
			await expect(via).toHaveAttribute('data-via', 'local', { timeout: 8_000 })
			await expect(via).toHaveText('same instance')

			// Card cleared from B's inbox; A's composer stays empty.
			await expect(inboxCard).toHaveCount(0)
			await expect(a.getByTestId('text-input')).toHaveValue('')

			// Both tabs' activity logs record a delivered entry for this text.
			await expect(a.getByTestId('activity-item').filter({ hasText: text }).first())
				.toContainText('delivered', { timeout: 8_000 })
			await expect(b.getByTestId('activity-item').filter({ hasText: text }).first())
				.toContainText('delivered', { timeout: 8_000 })
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('dismiss path: Dismiss -> A sees dismissed and the activity log agrees', async ({ browser }) => {
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await open(a)
			await open(b)
			const bId = await getMyId(b)
			await selectRecipient(a, bId)

			const text = `hi-${RUN}-dismiss`
			await a.getByTestId('text-input').fill(text)
			await a.getByTestId('send-button').click()

			const inboxCard = b.getByTestId('inbox-card').filter({ hasText: text })
			await expect(inboxCard).toBeVisible({ timeout: 8_000 })
			// Dismiss must not wear the warning dress. That yellow is reserved
			// for controls that deliberately induce chaos or failure, and
			// dismissing a notification does neither - it is simply the quieter
			// half of a pair against a success-dressed "Got it". Asserted as
			// absence of the reserved class, so the vocabulary holds while the
			// replacement hue stays a design choice.
			await expect(
				inboxCard.getByTestId('inbox-ack-dismiss'),
				'warning is reserved for controls that deliberately break something'
			).not.toHaveClass(/btn-warning/)
			await a.getByTestId('text-input').fill('Next draft')
			await inboxCard.getByTestId('inbox-ack-dismiss').click()

			await expect(a.getByTestId('outcome-kind')).toHaveText('dismissed', { timeout: 8_000 })
			await expect(a.getByTestId('outcome')).toContainText('replied "Dismiss"')
			await expect(a.getByTestId('text-input')).toHaveValue('Next draft')
			await expect(inboxCard).toHaveCount(0)
			await expect(a.getByTestId('activity-item').filter({ hasText: text }).first())
				.toContainText('dismissed', { timeout: 8_000 })
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('timeout: B gets the card but never replies; A resolves timed out after the 8s window', async ({ browser }) => {
		test.setTimeout(30_000)
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await open(a)
			await open(b)
			const bId = await getMyId(b)
			await selectRecipient(a, bId)

			const text = `to-${RUN}`
			await a.getByTestId('text-input').fill(text)
			await a.getByTestId('send-button').click()

			// B receives the card but deliberately does NOT ack it.
			const inboxCard = b.getByTestId('inbox-card').filter({ hasText: text })
			await expect(inboxCard).toBeVisible({ timeout: 8_000 })

			// After the 8s push timeout the send resolves as timed out - this
			// is the real server-side PUSH_TIMEOUT_MS branch, not a client guess.
			await expect(a.getByTestId('outcome-kind')).toHaveText('timed out', { timeout: 15_000 })
			await expect(a.getByTestId('text-input')).toHaveValue(text)
			// The un-acked card is still sitting in B's inbox (the recipient's
			// promise never resolved; only the sender's await timed out).
			await expect(inboxCard).toBeVisible()
			// Activity records the timeout for this text.
			await expect(a.getByTestId('activity-item').filter({ hasText: text }).first())
				.toContainText('timed out', { timeout: 8_000 })
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('schedule + fire: both tabs see the queued entry with a countdown; the cron drains it into B\'s inbox', async ({ browser }) => {
		test.setTimeout(30_000)
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await open(a)
			await open(b)
			const bId = await getMyId(b)
			await selectRecipient(a, bId)

			// Schedule 5s out: a comfortable window to observe the entry on
			// both tabs before the cron drains it, still fast overall.
			const text = `sched-${RUN}-fire`
			await a.getByTestId('text-input').fill(text)
			await a.getByTestId('schedule-input').fill('5')
			await expect(a.getByTestId('send-button')).toHaveText('Schedule (5s)')
			await a.getByTestId('send-button').click()

			// The outcome banner reports scheduled (not delivered).
			await expect(a.getByTestId('outcome-kind')).toHaveText('scheduled', { timeout: 5_000 })

			// The queue stream fans out to BOTH tabs, with a live "in Ns" badge.
			const aItem = a.getByTestId('scheduled-item').filter({ hasText: text })
			const bItem = b.getByTestId('scheduled-item').filter({ hasText: text })
			await expect(aItem).toBeVisible({ timeout: 5_000 })
			await expect(bItem).toBeVisible({ timeout: 5_000 })
			await expect(aItem).toContainText(/in \d+s/)

			// The 1Hz cron tick drains the due entry: B's inbox gets the card,
			// the queue drops it on both tabs, and activity logs a 'fired' event.
			const inboxCard = b.getByTestId('inbox-card').filter({ hasText: text })
			await expect(inboxCard).toBeVisible({ timeout: 10_000 })
			await inboxCard.getByTestId('inbox-ack-ok').click()
			await expect(aItem).toHaveCount(0, { timeout: 5_000 })
			await expect(bItem).toHaveCount(0)
			// Acknowledgement produces a newer row for the same push. The fired
			// receipt must still be present between the outcome and the schedule.
			const kinds = a.getByTestId('activity-item').filter({ hasText: text }).getByTestId('activity-kind')
			await expect(kinds).toHaveText(['delivered', 'fired', 'scheduled'], { timeout: 8_000 })
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('schedule + cancel: cancel before fire removes the entry on both tabs; activity shows cancelled, no card fires', async ({ browser }) => {
		test.setTimeout(30_000)
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await open(a)
			await open(b)
			const bId = await getMyId(b)
			await selectRecipient(a, bId)

			// Schedule far enough out that we have time to cancel it.
			const text = `sched-${RUN}-cancel`
			await a.getByTestId('text-input').fill(text)
			await a.getByTestId('schedule-input').fill('30')
			await a.getByTestId('send-button').click()
			await expect(a.getByTestId('outcome-kind')).toHaveText('scheduled', { timeout: 5_000 })

			const aItem = a.getByTestId('scheduled-item').filter({ hasText: text })
			const bItem = b.getByTestId('scheduled-item').filter({ hasText: text })
			await expect(aItem).toBeVisible({ timeout: 5_000 })
			await expect(bItem).toBeVisible({ timeout: 5_000 })

			// Cancel is the row's only, time-critical action: real button
			// chrome at ack-button size, not ghost btn-xs.
			await expect(aItem.getByRole('button', { name: 'Cancel' })).toHaveClass(/btn-outline/)
			await expect(aItem.getByRole('button', { name: 'Cancel' })).toHaveClass(/btn-sm/)

			// Cancel from A; the deletion fans out to B too.
			await aItem.getByRole('button', { name: 'Cancel' }).click()
			await expect(aItem).toHaveCount(0, { timeout: 5_000 })
			await expect(bItem).toHaveCount(0, { timeout: 5_000 })

			// Activity records a cancelled entry for this text.
			await expect(a.getByTestId('activity-item').filter({ hasText: text }).first())
				.toContainText('cancelled', { timeout: 5_000 })

			// No card ever fires: wait past a couple of cron ticks and confirm
			// B's inbox stayed empty for this text.
			await a.waitForTimeout(2_500)
			await expect(b.getByTestId('inbox-card').filter({ hasText: text })).toHaveCount(0)
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('a sender at the per-sender cap is told why the next schedule was refused', async ({ browser }) => {
		test.setTimeout(45_000)
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const item = (n) => a.getByTestId('scheduled-item').filter({ hasText: `sched-${RUN}-cap-${n}` })
		try {
			await open(a)
			await open(b)
			await selectRecipient(a, await getMyId(b))
			await a.getByTestId('schedule-input').fill('30')
			// Five pending entries are this sender's whole allowance.
			for (let n = 1; n <= 5; n++) {
				await a.getByTestId('text-input').fill(`sched-${RUN}-cap-${n}`)
				await a.getByTestId('send-button').click()
				await expect(item(n)).toBeVisible({ timeout: 5_000 })
			}
			await a.getByTestId('text-input').fill(`sched-${RUN}-cap-6`)
			await a.getByTestId('send-button').click()
			await expect(a.getByTestId('outcome-kind')).toHaveText('error', { timeout: 5_000 })
			await expect(a.getByTestId('outcome')).toContainText('cancel one or wait for one to fire')
			await expect(item(6)).toHaveCount(0)

			// Cancelling one frees its slot for the next schedule.
			await item(1).getByRole('button', { name: 'Cancel' }).click()
			await expect(item(1)).toHaveCount(0, { timeout: 5_000 })
			await a.getByTestId('send-button').click()
			await expect(a.getByTestId('outcome-kind')).toHaveText('scheduled', { timeout: 5_000 })
			await expect(item(6)).toBeVisible({ timeout: 5_000 })

			for (const n of [2, 3, 4, 5, 6]) {
				await item(n).getByRole('button', { name: 'Cancel' }).click()
				await expect(item(n)).toHaveCount(0, { timeout: 5_000 })
			}
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('primary controls meet the 44px floor on a coarse-pointer rung', async ({ browser }) => {
		const { context, page } = await openTouchPage(browser)
		try {
			await open(page)
			await expectTouchTarget(page.getByTestId('text-input'), { minWidth: 0 })
			await expectTouchTarget(page.getByTestId('send-button'))
			await expectTouchTarget(page.getByTestId('schedule-input'), { minWidth: 0 })
			await expectTouchTarget(page.getByTestId('schedule-dec'))
			await expectTouchTarget(page.getByTestId('schedule-inc'))
			// Exact-value precision: stepper taps move the schedule by exactly one
			// second - asserted off the default so a stale 0 cannot pass vacuously.
			await page.getByTestId('schedule-inc').tap()
			await page.getByTestId('schedule-inc').tap()
			await expect(page.getByTestId('schedule-input')).toHaveValue('2')
			await page.getByTestId('schedule-dec').tap()
			await expect(page.getByTestId('schedule-input')).toHaveValue('1')
		} finally {
			await context.close()
		}
	})
})
