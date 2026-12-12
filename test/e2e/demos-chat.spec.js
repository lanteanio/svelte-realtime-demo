import { test, expect } from '@playwright/test'
import { WebSocket } from 'ws'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { CHAT_ROOM_LIMITS } from '../../src/lib/server/chat-rooms.js'
import { contrastOfComputed, waitForWS } from './helpers.js'
import { connect } from './visitor-sockets.js'
import { callRpc } from './ws-rpc.js'
import { toWebSocketURL, toHandshakeOrigin } from '../../scripts/test-target.mjs'
import { captureAttachedTopics, setSessionTenant } from './tenants-helpers.js'

// Exhaustive human-like coverage for /demos/chat and /demos/chat/[roomId] on
// a single instance. Drives every interactive element - room links, message
// input, Send, Retry x5, Enter-to-send, join/leave, the back link - and
// asserts REAL outcomes (message fan-out, sender identity, presence
// in/decrement, idempotent dedup, reload persistence, the FORBIDDEN denial),
// not a smoke check. The cross-replica cluster assertions live in the sibling
// demos-chat.cluster.spec.js (cluster tier, needs two instances).
//
// Rooms share Redis capacity and expire after idle time. Use a unique room
// ID for each test that needs its own messages or presence.

let roomSeq = 0
const freshRoom = (label) => `e2e-chat-${label}-${Date.now()}-${roomSeq++}`

async function presenceCount(page) {
	const raw = (await page.getByTestId('presence-count').textContent()) ?? ''
	return Number(raw.trim().split(' ')[0] || 0)
}

async function openRoom(page, room) {
	await page.goto(`/demos/chat/${room}`)
	await waitForWS(page)
}

test.describe('/demos/chat picker', () => {
	test('lists the three rooms with labels and descriptions', async ({ page }) => {
		await page.goto('/demos/chat')
		for (const id of ['general', 'random', 'private']) {
			await expect(page.getByTestId(`room-link-${id}`)).toBeVisible()
		}
		await expect(page.getByTestId('room-link-general')).toContainText('General')
		await expect(page.getByTestId('room-link-private')).toContainText('Members-only')
	})

	// A hover background shift was the only cue that the room cards were
	// navigable, and hover never fires on touch - so on a phone the lobby read
	// as three descriptions and the page's single required action had no
	// signifier at all. Asserted on a COARSE-POINTER context, because that is
	// the modality where the old cue was definitionally absent; a fine-pointer
	// check would pass on the hover style that was never the problem.
	test('every room card carries a visible door handle where hover never fires', async ({ browser }) => {
		const context = await browser.newContext({ hasTouch: true, viewport: { width: 390, height: 844 } })
		const page = await context.newPage()
		try {
			await page.goto('/demos/chat')
			await waitForWS(page)
			for (const id of ['general', 'random', 'private']) {
				const signifier = page.getByTestId(`room-enter-${id}`)
				await expect(signifier).toBeVisible()
				// Inside the link, so it reads as part of the door rather than as
				// decoration parked beside it.
				await expect(page.getByTestId(`room-link-${id}`).getByTestId(`room-enter-${id}`)).toHaveCount(1)
			}
		} finally {
			await context.close()
		}
	})

	test('a room link navigates into the room surface', async ({ page }) => {
		await page.goto('/demos/chat')
		await page.getByTestId('room-link-general').click()
		await expect(page).toHaveURL(/\/demos\/chat\/general$/)
		await expect(page.getByTestId('messages')).toBeVisible()
	})

	test('room cards show live occupancy as members join and leave', async ({ browser }) => {
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const ctxC = await browser.newContext()
		const lobby = await ctxA.newPage()
		const member = await ctxB.newPage()
		const otherMember = await ctxC.newPage()
		try {
			// The separate navigation case uses General. Start from an untouched room.
			await lobby.goto('/demos/chat')
			await waitForWS(lobby)
			const count = lobby.getByTestId('room-count-random')
			await expect(count).toHaveText('0 in the room')
			await openRoom(member, 'random')
			await expect(member.getByTestId('presence-count')).toHaveText('1 online')
			await expect(count).toHaveText('1 in the room')
			await openRoom(otherMember, 'random')
			await expect(otherMember.getByTestId('presence-count')).toHaveText('2 online')
			await expect(count).toHaveText('2 in the room')
			await ctxB.close()
			await expect(count).toHaveText('1 in the room')
			await ctxC.close()
			await expect(count).toHaveText('0 in the room')
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close(), ctxC.close()])
		}
	})
})

test.describe('/demos/chat/[roomId]', () => {
	test('private room denies the subscribe and disables every send affordance', async ({ page }) => {
		await page.goto('/demos/chat/private')
		const banner = page.getByTestId('forbidden-banner')
		await expect(banner).toBeVisible({ timeout: 10_000 })
		const [text, background] = await banner.getByText('This room is members-only.', { exact: false }).evaluate(el => [
			getComputedStyle(el).color,
			getComputedStyle(el.closest('[role="alert"]')).backgroundColor
		])
		expect(contrastOfComputed(text, background)).toBeGreaterThanOrEqual(4.5)
		await expect(page.getByText('Open this page in two tabs', { exact: false })).toHaveCount(0)
		await expect(page.getByTestId('send-button')).toBeDisabled()
		await expect(page.getByTestId('retry-five-button')).toBeDisabled()
		await expect(page.getByTestId('message-input')).toBeDisabled()
		await expect(page.getByTestId('message-input')).toHaveAttribute('placeholder', /denied room/i)
	})

	// A session with a tenant subscribes to `@t/<tenant>/demos:chat:private`;
	// the members-only gate must hold on that topic as well.
	test('private room still denies the subscribe when the session carries a tenant', async ({ page }) => {
		// The setup document can open its own socket while the lobby starts.
		// Configure the shared session on a separate page before observing this one.
		const setup = await page.context().newPage()
		try {
			await setSessionTenant(setup, 'acme')
		} finally {
			await setup.close()
		}
		const attached = captureAttachedTopics(page)
		let sockets = 0
		page.on('websocket', () => { sockets++ })
		// A refused subscribe announces no topic, so the lobby's admitted
		// subscribes show the socket is the tenant's; the room opens on that
		// same socket through client-side navigation.
		await page.goto('/demos/chat')
		await waitForWS(page)
		await expect.poll(() => attached.some((topic) => topic.startsWith('@t/acme/'))).toBe(true)
		await page.getByTestId('room-link-private').click()
		await expect(page.getByTestId('forbidden-banner')).toBeVisible({ timeout: 10_000 })
		await expect(page.getByTestId('send-button')).toBeDisabled()
		await expect(page.getByTestId('message-input')).toBeDisabled()
		expect(sockets).toBe(1)
		expect(attached.some((topic) => topic.includes('demos:chat:private'))).toBe(false)
	})

	test('a fresh room starts empty and reports one participant (self)', async ({ page }) => {
		await openRoom(page, freshRoom('empty'))
		await expect(page.getByTestId('messages')).toContainText(/No messages yet/i)
		await expect.poll(() => presenceCount(page), { timeout: 15_000 }).toBe(1)
	})

	test('Send is gated on a non-empty draft and posts a message with sender identity', async ({ page }) => {
		await openRoom(page, freshRoom('send'))

		// Empty draft: Send stays disabled.
		await expect(page.getByTestId('send-button')).toBeDisabled()

		const text = `hello-${Date.now()}`
		await page.getByTestId('message-input').fill(text)
		await expect(page.getByTestId('send-button')).toBeEnabled()
		await page.getByTestId('send-button').click()

		// The message lands exactly once, renders a non-empty sender name, and
		// the input clears. The aside surfaces the idempotency key that was used.
		const row = page.getByTestId('messages').locator('li', { hasText: text })
		await expect(row).toHaveCount(1, { timeout: 10_000 })
		await expect(row.locator('.font-semibold')).not.toBeEmpty()
		await expect(page.getByTestId('message-input')).toHaveValue('')
		await expect(page.locator('text=Last idempotencyKey:')).toBeVisible()
	})

	test('Enter submits the message', async ({ page }) => {
		await openRoom(page, freshRoom('enter'))
		const text = `enter-${Date.now()}`
		await page.getByTestId('message-input').fill(text)
		await page.getByTestId('message-input').press('Enter')
		await expect(page.getByTestId('messages').locator('li', { hasText: text })).toHaveCount(1, { timeout: 10_000 })
	})

	test('a pending inventory blocks new rooms but leaves an open room ready to retry', async ({ page, baseURL }) => {
		const raw = process.env.REDIS_URL
		const isolated = raw && new URL(raw).hostname === '127.0.0.1' &&
			/^srd-test-redis-\d+-\d+$/.test(process.env.TEST_REDIS_CONTAINER ?? '')
		test.skip(!isolated, 'inventory fixture requires disposable loopback Redis')
		const { redis } = createRedisClient({ url: raw, autoShutdown: false })
		const sockets = []
		const legacy = freshRoom('legacy')
		const room = freshRoom('pending')
		const removeFixture = () => redis.multi()
			.zrem('demos:chat:reconcile-pending', legacy)
			.zrem('demos:chat:dirty', legacy)
			.del('demos:chat:room:' + legacy).exec()
		try {
			await openRoom(page, 'random')
			await expect(page.getByTestId('presence-count')).toHaveText(/[1-9]\d* online/)
			const { ws } = await connect(baseURL, '', sockets)
			// A legacy list over the message limit cannot be adopted until
			// cleanup shortens it. Keep the inventory pending across warmups.
			await redis.multi()
				.rpush('demos:chat:room:' + legacy, ...Array(CHAT_ROOM_LIMITS.messagesPerRoom + 1).fill('{}'))
				.zadd('demos:chat:reconcile-pending', Date.now(), legacy).exec()
			await expect(callRpc(ws, 'demos/chat/chat/__data', [room], { stream: true }))
				.rejects.toMatchObject({ code: 'CHAT_CHECKING' })
			await expect(callRpc(ws, 'demos/chat/sendMessage', ['random', 'waiting']))
				.rejects.toMatchObject({ code: 'CHAT_CHECKING' })
			const input = page.getByTestId('message-input')
			const send = page.getByTestId('send-button')
			const banner = page.getByTestId('room-checking-banner')
			const message = freshRoom('retry')
			await input.fill(message)
			await send.click()
			await expect(banner).toContainText('You can retry this message shortly.')
			await expect(input).toHaveValue(message)
			await expect(send).toBeEnabled()
			await removeFixture()
			await send.click()
			await expect(page.getByTestId('messages')).toContainText(message)
			await expect(banner).toHaveCount(0)
		} finally {
			for (const socket of sockets) socket.terminate()
			try { await removeFixture() } finally { await redis.quit() }
		}
	})

	test('a network-full send in an open room can be retried after capacity returns', async ({ page }) => {
		const raw = process.env.REDIS_URL
		const isolated = raw && new URL(raw).hostname === '127.0.0.1' &&
			/^srd-test-redis-\d+-\d+$/.test(process.env.TEST_REDIS_CONTAINER ?? '')
		test.skip(!isolated, 'network budget fixture requires disposable loopback Redis')
		const { redis } = createRedisClient({ url: raw, autoShutdown: false })
		try {
			await openRoom(page, 'random')
			const input = page.getByTestId('message-input')
			const send = page.getByTestId('send-button')
			const text = `chat-network-${Date.now()}`
			await input.fill(`${text}-first`)
			await send.click()
			await expect(page.getByTestId('messages')).toContainText(`${text}-first`)
			const charge = JSON.parse(await redis.lindex('demos:chat:charges:random', -1))
			const source = charge[3]
			expect(source).toMatch(/^[a-f0-9]{64}$/)
			const key = 'demos:chat:source-bytes'
			const retained = await redis.hget(key, source)
			expect(Number(retained)).toBeGreaterThan(0)
			await redis.hset(key, source, CHAT_ROOM_LIMITS.bytesPerSource)
			try {
				await input.fill(`${text}-retry`)
				await send.click()
				await expect(page.getByTestId('room-full-banner')).toContainText('You can retry this message here.')
				await expect(send).toBeEnabled()
				await expect(input).toHaveValue(`${text}-retry`)
			} finally {
				await redis.hset(key, source, retained)
			}
			await send.click()
			await expect(page.getByTestId('messages')).toContainText(`${text}-retry`)
			await expect(page.getByTestId('room-full-banner')).toHaveCount(0)
		} finally {
			await redis.quit()
		}
	})

	test('two tabs in one room see each other messages and presence, both directions', async ({ browser }) => {
		test.setTimeout(60_000)
		const room = freshRoom('duplex')
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await openRoom(a, room)
			await openRoom(b, room)

			// Both report two participants once both subscribes land.
			await expect.poll(() => presenceCount(a), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
			await expect.poll(() => presenceCount(b), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)

			const fromA = `from-a-${Date.now()}`
			await a.getByTestId('message-input').fill(fromA)
			await a.getByTestId('send-button').click()
			await expect(a.getByTestId('messages')).toContainText(fromA, { timeout: 10_000 })
			await expect(b.getByTestId('messages')).toContainText(fromA, { timeout: 10_000 })

			const fromB = `from-b-${Date.now()}`
			await b.getByTestId('message-input').fill(fromB)
			await b.getByTestId('send-button').click()
			await expect(b.getByTestId('messages')).toContainText(fromB, { timeout: 10_000 })
			await expect(a.getByTestId('messages')).toContainText(fromB, { timeout: 10_000 })
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('presence decrements when a participant leaves', async ({ browser }) => {
		test.setTimeout(90_000)
		const room = freshRoom('leave')
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await openRoom(a, room)
			await openRoom(b, room)
			await expect.poll(() => presenceCount(a), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)

			// B leaves. A's roster must shed the departed user, not leak it.
			await ctxB.close()
			await expect.poll(() => presenceCount(a), { timeout: 45_000 }).toBe(1)
		} finally {
			await ctxA.close()
			await ctxB.close().catch(() => {})
		}
	})

	test('Retry x5 with one idempotency key posts exactly one message', async ({ page }) => {
		const calls = []
		page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
			if (typeof payload !== 'string') return
			let frame
			try { frame = JSON.parse(payload) } catch { return }
			if (frame?.rpc === 'demos/chat/sendMessage') calls.push(frame)
		}))
		await openRoom(page, freshRoom('retry'))
		const text = `retry-${Date.now()}`
		await page.getByTestId('message-input').fill(text)
		await page.getByTestId('retry-five-button').click()

		await expect(page.getByTestId('messages')).toContainText(text, { timeout: 10_000 })
		await expect(page.getByTestId('message-input')).toHaveValue('')
		expect(calls).toHaveLength(5)
		expect(new Set(calls.map(call => call.id)).size).toBe(5)
		expect(calls[0].idempotencyKey).toBeTruthy()
		expect(new Set(calls.map(call => call.idempotencyKey)).size).toBe(1)
		await expect(page.getByTestId('messages').locator('li', { hasText: text })).toHaveCount(1)
	})

	test('messages survive a reload (loader rehydrates from Redis)', async ({ page }) => {
		const room = freshRoom('persist')
		await openRoom(page, room)
		const retention = page.getByTestId('chat-retention')
		await expect(retention).toContainText('up to 100 recent messages')
		await expect(retention).toContainText('two hours without a post')
		await expect(retention).toContainText('clears batches periodically')
		const text = `persist-${Date.now()}`
		await page.getByTestId('message-input').fill(text)
		await page.getByTestId('send-button').click()
		await expect(page.getByTestId('messages')).toContainText(text, { timeout: 10_000 })

		await page.reload()
		await waitForWS(page)
		await expect(page.getByTestId('messages').locator('li', { hasText: text })).toHaveCount(1, { timeout: 10_000 })
	})

	test('the Rooms back link returns to the picker', async ({ page }) => {
		await openRoom(page, freshRoom('back'))
		// Scope to the room header: the demos sidebar (an <aside>) also links to
		// /demos/chat, so an unscoped link locator would be ambiguous.
		await page.locator('header a[href="/demos/chat"]').click()
		await expect(page).toHaveURL(/\/demos\/chat$/)
		await expect(page.getByTestId('room-link-general')).toBeVisible()
	})
})

test.describe('/demos/chat room names', () => {
	test('a malformed room id is refused for the join, the roster and a send, over the wire', async ({ baseURL }) => {
		const address = toWebSocketURL(baseURL)
		const ws = new WebSocket(address, { origin: toHandshakeOrigin(address), handshakeTimeout: 10_000 })
		try {
			await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
			const lobby = await callRpc(ws, 'demos/chat/chat/__rooms', [], { stream: true })
			expect(Array.isArray(lobby)).toBe(true)
			const malformed = `${'x'.repeat(65)}-${Date.now()}`
			for (const roomId of [malformed, 'not a room', 'a:b']) {
				await expect(callRpc(ws, 'demos/chat/chat/__data', [roomId], { stream: true })).rejects.toMatchObject({ code: 'VALIDATION' })
				await expect(callRpc(ws, 'demos/chat/chat/__presence', [roomId], { stream: true })).rejects.toMatchObject({ code: 'VALIDATION' })
				await expect(callRpc(ws, 'demos/chat/sendMessage', [roomId, 'hello'])).rejects.toMatchObject({ code: 'VALIDATION' })
			}
			// The same socket can still open a fresh, well-formed room and post to
			// it, and the lobby lists that room but none of the refused names.
			const room = freshRoom('wire')
			await callRpc(ws, 'demos/chat/chat/__data', [room], { stream: true })
			const text = `hello-${Date.now()}`
			await expect(callRpc(ws, 'demos/chat/sendMessage', [room, text])).resolves.toMatchObject({ text })
			const listed = JSON.stringify(await callRpc(ws, 'demos/chat/chat/__rooms', [], { stream: true }))
			expect(listed).toContain(room)
			for (const roomId of [malformed, 'not a room', 'a:b']) expect(listed).not.toContain(roomId)
		} finally {
			ws.close()
		}
	})

	test('a malformed room name in the address shows why and disables sending', async ({ page }) => {
		await page.goto('/demos/chat/not%20a%20room')
		await expect(page.getByTestId('room-name-banner')).toBeVisible({ timeout: 10_000 })
		await expect(page.getByTestId('room-name-banner')).toContainText('up to 64 characters')
		await expect(page.getByTestId('message-input')).toBeDisabled()
		await expect(page.getByTestId('send-button')).toBeDisabled()
		await expect(page.getByTestId('forbidden-banner')).toHaveCount(0)
	})

	test('a room refused because the chat allowance is full shows why and disables sending', async ({ page, baseURL }) => {
		// Earlier specs can have live rooms on this same test network. Exhaust
		// the visitor's room allowance or the network's remaining headroom.
		const sockets = []
		try {
			await page.goto('/demos/chat')
			await waitForWS(page)
			const identity = (await page.context().cookies()).find((cookie) => cookie.name === 'identity')
			expect(identity).toBeTruthy()
			const separateSource = process.env.LOCAL_E2E === '1' ? { localAddress: '127.0.0.2' } : undefined
			const helper = await connect(baseURL, `identity=${identity.value}`, sockets, separateSource)
			let admitted = 0
			for (let i = 0; i < CHAT_ROOM_LIMITS.roomsPerIdentity; i++) {
				try {
					await callRpc(helper.ws, 'demos/chat/chat/__data', [freshRoom(`cap-${i}`)], { stream: true })
					admitted++
				} catch (error) {
					if (error?.code !== 'FULL') throw error
					break
				}
			}
			expect(admitted).toBeGreaterThan(0)
			await expect(callRpc(helper.ws, 'demos/chat/chat/__data', [freshRoom('refused')], { stream: true }))
				.rejects.toMatchObject({ code: 'FULL' })
			helper.ws.close()
			await page.goto(`/demos/chat/${freshRoom('full')}`)
			const banner = page.getByTestId('room-full-banner')
			await expect(banner).toBeVisible({ timeout: 10_000 })
			await expect(banner).toContainText('Chat limits apply to each visitor, each network and the whole demo.')
			await expect(banner).toContainText('Capacity returns as rooms close and messages expire or are cleared.')
			await expect(banner.getByRole('link', { name: 'room list' })).toHaveAttribute('href', '/demos/chat')
			await expect(page.getByTestId('message-input')).toBeDisabled()
			await expect(page.getByTestId('message-input')).toHaveAttribute('placeholder', 'This room is not available')
			await expect(page.getByTestId('send-button')).toBeDisabled()
			await expect(page.getByTestId('retry-five-button')).toBeDisabled()
		} finally {
			for (const socket of sockets) socket.terminate()
		}
	})
})
