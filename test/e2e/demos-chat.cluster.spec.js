import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { CHAT_ROOM_LIMITS, createChatRooms } from '../../src/lib/server/chat-rooms.js'
import { test, expect } from '@playwright/test'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { waitForWS } from './helpers.js'
import { captureAttachedTopics, setSessionTenant } from './tenants-helpers.js'
import { connect, visitor } from './visitor-sockets.js'
import { callRpc } from './ws-rpc.js'

// Cross-replica coverage for /demos/chat: two tabs forced onto DIFFERENT
// SO_REUSEPORT replicas (instance A vs instance B) against shared Redis +
// Postgres. This is the tier that catches the cluster-only bugs the
// single-instance suite cannot see (presence relay, pub/sub fan-out).
//
// Runs in the cluster tier (playwright project 'cluster', which the local
// harness starts with two instances and INSTANCE_B set). Skipped elsewhere.

const INSTANCE_A = assertSafeE2ETarget(process.env.BASE_URL || 'http://localhost:3091').href.replace(/\/$/, '')
const INSTANCE_B = assertSafeE2ETarget(process.env.INSTANCE_B || 'http://localhost:3092').href.replace(/\/$/, '')

let roomSeq = 0
const freshRoom = (label) => `e2e-chat-${label}-${Date.now()}-${roomSeq++}`

async function presenceCount(page) {
	const raw = (await page.getByTestId('presence-count').textContent()) ?? ''
	return Number(raw.trim().split(' ')[0] || 0)
}

test.describe('cluster: /demos/chat cross-replica', () => {
	test.skip(!process.env.INSTANCE_B, 'requires INSTANCE_B (two instances on shared Redis/Postgres)')

	test('a message sent on replica A reaches a subscriber on replica B', async ({ browser }) => {
		test.setTimeout(60_000)
		const room = freshRoom('xrep-msg')
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await a.goto(`${INSTANCE_A}/demos/chat/${room}`)
			await b.goto(`${INSTANCE_B}/demos/chat/${room}`)
			await waitForWS(a)
			await waitForWS(b)

			const text = `xrep-${Date.now()}`
			await a.getByTestId('message-input').fill(text)
			await a.getByTestId('send-button').click()
			await expect(a.getByTestId('messages')).toContainText(text, { timeout: 15_000 })
			// The cross-replica pub/sub fan-out must deliver it to the B subscriber.
			await expect(b.getByTestId('messages')).toContainText(text, { timeout: 15_000 })
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('presence aggregates across replicas', async ({ browser }) => {
		test.setTimeout(60_000)
		const room = freshRoom('xrep-pres')
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await a.goto(`${INSTANCE_A}/demos/chat/${room}`)
			await b.goto(`${INSTANCE_B}/demos/chat/${room}`)
			await waitForWS(a)
			await waitForWS(b)
			// The cross-replica presence relay must aggregate both tabs so each
			// side reports two participants, not just its local one.
			await expect.poll(() => presenceCount(a), { timeout: 20_000 }).toBeGreaterThanOrEqual(2)
			await expect.poll(() => presenceCount(b), { timeout: 20_000 }).toBeGreaterThanOrEqual(2)
		} finally {
			await ctxA.close()
			await ctxB.close()
		}
	})

	test('presence decrements across replicas when a remote participant leaves', async ({ browser }) => {
		test.setTimeout(90_000)
		const room = freshRoom('xrep-leave')
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await a.goto(`${INSTANCE_A}/demos/chat/${room}`)
			await b.goto(`${INSTANCE_B}/demos/chat/${room}`)
			await waitForWS(a)
			await waitForWS(b)
			await expect.poll(() => presenceCount(a), { timeout: 20_000 }).toBeGreaterThanOrEqual(2)

			// The B participant (on replica B) leaves. The cross-replica presence
			// relay must decrement A's roster back to just itself. This is the
			// exact leave-decrement path that leaks on the cluster (see the
			// live.room cross-replica presence relay bug), so this test is the
			// highest-value cluster assertion for chat.
			await ctxB.close()
			await expect.poll(() => presenceCount(a), { timeout: 45_000 }).toBe(1)
		} finally {
			await ctxA.close()
			await ctxB.close().catch(() => {})
		}
	})
})

test('a live room retains its slot through cleanup while a second worker enforces the creator limit', async ({ browser }) => {
	test.skip(process.env.LOCAL_E2E !== '1' || !process.env.INSTANCE_B, 'requires the isolated cluster Redis and two workers')
	const url = new URL(process.env.REDIS_URL)
	expect(['127.0.0.1', 'localhost', '[::1]']).toContain(url.hostname)
	const redis = createRedisClient({ url: url.href, autoShutdown: false }).redis
	const store = createChatRooms(redis)
	const context = await browser.newContext()
	const active = freshRoom('lease')
	const declined = freshRoom('declined')
	const lobbyKey = '__live-rooms:demos/chat/chat'
	try {
		const a = await context.newPage()
		const b = await context.newPage()
		await a.goto(INSTANCE_A + '/demos/chat/' + active)
		await waitForWS(a)
		await expect.poll(() => presenceCount(a)).toBeGreaterThanOrEqual(1)
		const cookie = (await context.cookies()).find(item => item.name === 'identity')
		expect(Boolean(cookie)).toBe(true)
		const owner = await redis.hget('identity-session:' + cookie.value, 'id')
		expect(Boolean(owner)).toBe(true)
		await expect.poll(async () => Number(await redis.hget(lobbyKey, 'c:demos:chat:' + active))).toBeGreaterThan(0)
		for (let i = 1; i < CHAT_ROOM_LIMITS.roomsPerIdentity; i++) {
			expect(await store.admit(active + '-' + i, owner)).toBe(true)
		}
		await b.goto(INSTANCE_B + '/demos/chat/' + declined)
		await waitForWS(b)
		await expect(b.getByTestId('room-full-banner')).toBeVisible()
		await expect(b.getByTestId('send-button')).toBeDisabled()
		await expect(b.getByTestId('messages')).toContainText('Messages unavailable.')
		expect(await redis.hexists(lobbyKey, 'c:demos:chat:' + declined)).toBe(0)
		await store.empty(active)
		await a.getByTestId('message-input').fill('Still here after cleanup')
		await a.getByTestId('send-button').click()
		await expect(a.getByTestId('messages')).toContainText('Still here after cleanup')
	} finally {
		await context.close()
		await redis.quit()
	}
})

test('a scoped writer evicts the same shared history row from other scopes on another worker', async ({ browser }) => {
	test.skip(process.env.LOCAL_E2E !== '1' || !process.env.INSTANCE_B, 'requires isolated cluster Redis and two workers')
	test.setTimeout(60_000)
	const url = new URL(process.env.REDIS_URL)
	expect(['127.0.0.1', 'localhost', '[::1]']).toContain(url.hostname)
	const redis = createRedisClient({ url: url.href, autoShutdown: false }).redis
	const store = createChatRooms(redis)
	const room = freshRoom('scoped-history')
	const owner = 'fixture-' + room
	const oldest = 'First retained message'
	const writerContext = await browser.newContext({ baseURL: INSTANCE_A })
	const bareContext = await browser.newContext({ baseURL: INSTANCE_B })
	const otherContext = await browser.newContext({ baseURL: INSTANCE_B })
	try {
		for (let i = 0; i < CHAT_ROOM_LIMITS.messagesPerRoom; i++) {
			const message = { id: crypto.randomUUID(), userId: owner, name: 'History fixture', color: '#888888',
				text: i === 0 ? oldest : 'Retained message ' + i, ts: Date.now() }
			expect((await store.push(room, JSON.stringify(message), owner)).admitted).toBe(true)
		}
		const [writer, bare, other] = await Promise.all([writerContext.newPage(), bareContext.newPage(), otherContext.newPage()])
		await Promise.all([setSessionTenant(writer, 'acme'), setSessionTenant(other, 'globex')])
		const readers = [writer, bare, other]
		const topics = ['@t/acme/', '', '@t/globex/'].map(prefix => prefix + 'demos:chat:' + room)
		await Promise.all(readers.map(async (page, index) => {
			const attached = captureAttachedTopics(page)
			await page.goto('/demos/chat/' + room)
			await waitForWS(page)
			await expect.poll(() => attached).toContain(topics[index])
			await expect(page.getByTestId('messages')).toContainText(oldest)
		}))
		await writer.getByTestId('message-input').fill('Acme replacement')
		await writer.getByTestId('send-button').click()
		for (const reader of readers) {
			await expect(reader.getByTestId('messages')).toContainText('Acme replacement')
			await expect(reader.getByTestId('messages')).not.toContainText(oldest)
			await expect(reader.getByTestId('messages')).toContainText('Retained message 1')
		}
	} finally {
		await Promise.all([writerContext.close(), bareContext.close(), otherContext.close(), redis.quit()])
	}
})

test('cookie-less reconnect churn shares one anonymous chat quota across replicas without collapsing cookie-backed visitors', async ({ playwright }) => {
	test.skip(process.env.LOCAL_E2E !== '1' || !process.env.INSTANCE_B, 'requires isolated cluster Redis and two workers')
	test.setTimeout(60_000)
	const sockets = []
	try {
		for (let i = 0; i < CHAT_ROOM_LIMITS.roomsPerIdentity; i++) {
			const target = i % 2 === 0 ? INSTANCE_A : INSTANCE_B
			const anon = await connect(target, '', sockets)
			await callRpc(anon.ws, 'demos/chat/chat/__data', [freshRoom(`anon-churn-${i}`)], { stream: true })
			anon.ws.close()
		}
		// Anonymous Forget me revokes only the ephemeral connection id, never the shared source quota.
		const forgetter = await connect(INSTANCE_A, '', sockets)
		const forgotten = await callRpc(forgetter.ws, 'demos/forget/forgetMe', [])
		expect(forgotten.ok).toBe(true)
		forgetter.ws.close()

		const ninth = await connect(INSTANCE_B, '', sockets)
		const refusedRoom = freshRoom('anon-refused')
		await expect(callRpc(ninth.ws, 'demos/chat/chat/__data', [refusedRoom], { stream: true }))
			.rejects.toMatchObject({ code: 'FULL' })
		await expect(callRpc(ninth.ws, 'demos/chat/sendMessage', [refusedRoom, 'blocked']))
			.rejects.toMatchObject({ code: 'FULL' })

		const identified = await connect(INSTANCE_B, await visitor(playwright, INSTANCE_A), sockets)
		const allowedRoom = freshRoom('identified-control')
		await callRpc(identified.ws, 'demos/chat/chat/__data', [allowedRoom], { stream: true })
		await expect(callRpc(identified.ws, 'demos/chat/sendMessage', [allowedRoom, 'allowed']))
			.resolves.toMatchObject({ text: 'allowed' })
	} finally {
		for (const socket of sockets) socket.terminate()
	}
})
