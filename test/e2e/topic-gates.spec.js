import { test, expect } from '@playwright/test'
import { WebSocket } from 'ws'
import { callRpc } from './ws-rpc.js'
import { toWebSocketURL, toHandshakeOrigin } from '../../scripts/test-target.mjs'

// The app's topic gates (the org audit logs and the members-only chat room)
// driven over raw sockets, the way a client that skips the UI would. Every
// refusal is checked against a sentinel the same socket is allowed to see,
// sent after the refused attempt, so an absence is only read once the socket
// has demonstrably received what came after it.

/** A fresh visitor with the given org and tenant; returns its cookie. */
async function visitor(playwright, baseURL, { org, tenant }) {
	const api = await playwright.request.newContext()
	try {
		const page = await api.get(new URL('/__data.json', baseURL).href)
		expect(page.status()).toBe(200)
		const issued = [page.headers()['set-cookie'] ?? ''].flat().join('\n')
		const cookie = issued.split('\n').find((line) => line.startsWith('identity='))?.split(';', 1)[0]
		expect(cookie, 'the page issues an identity cookie').toMatch(/^identity=[A-Za-z0-9_-]{22}$/)
		for (const [path, body] of [['/api/demos/set-org', { org }], ['/api/demos/set-tenant', { tenant }]]) {
			const response = await api.post(new URL(path, baseURL).href, { headers: { Cookie: cookie }, data: body })
			expect(response.status(), `${path} ${await response.text()}`).toBe(200)
		}
		return cookie
	} finally {
		await api.dispose()
	}
}

/** Open a socket for `cookie`; every text frame it receives lands in `frames`. */
async function connect(baseURL, cookie, sockets) {
	const address = toWebSocketURL(baseURL)
	const ws = new WebSocket(address, { origin: toHandshakeOrigin(address), headers: { Cookie: cookie }, handshakeTimeout: 10_000 })
	sockets.push(ws)
	/** @type {string[]} */
	const frames = []
	ws.on('message', (raw) => frames.push(raw.toString()))
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
	return { ws, frames }
}

/** Every JSON frame received so far, with batch envelopes unpacked. */
function envelopes(frames) {
	const out = []
	for (const raw of frames) {
		let frame
		try { frame = JSON.parse(raw) } catch { continue }
		if (frame?.type === 'batch' && Array.isArray(frame.events)) out.push(...frame.events)
		else out.push(frame)
	}
	return out
}

/** Send one adapter control frame and wait for the first envelope `match` accepts. */
async function control(socket, frame, match) {
	const seen = socket.frames.length
	socket.ws.send(JSON.stringify(frame))
	let found
	await expect.poll(() => (found = envelopes(socket.frames.slice(seen)).find(match)), { timeout: 10_000 }).toBeTruthy()
	return found
}

const wireTopic = (tenant, topic) => (tenant ? `@t/${tenant}/${topic}` : topic)
const otherTenant = (tenant) => (tenant === 'acme' ? 'globex' : 'acme')
const label = (tenant) => (tenant ? `with tenant ${tenant}` : 'without a tenant')

test.describe('topic gates on the wire', () => {
	for (const tenant of [null, 'acme', 'globex']) {
		test(`another org's audit log stays closed ${label(tenant)}`, async ({ playwright, baseURL }) => {
			const sockets = []
			try {
				const foreign = [`globex-only-${crypto.randomUUID()}`, `globex-only-${crypto.randomUUID()}`]
				const own = [`acme-own-${crypto.randomUUID()}`, `acme-own-${crypto.randomUUID()}`]
				const writer = await connect(baseURL, await visitor(playwright, baseURL, { org: 'globex', tenant }), sockets)
				const outsider = await connect(baseURL, await visitor(playwright, baseURL, { org: 'acme', tenant }), sockets)

				await callRpc(writer.ws, 'demos/denials/appendEntry', ['globex', foreign[0]])
				await callRpc(outsider.ws, 'demos/denials/appendEntry', ['acme', own[0]])

				// Same-org read through the stream RPC is the positive control.
				const ownLog = await callRpc(outsider.ws, 'demos/denials/auditLog', ['acme'], { stream: true })
				expect(JSON.stringify(ownLog)).toContain(own[0])
				await expect(callRpc(outsider.ws, 'demos/denials/auditLog', ['globex'], { stream: true })).rejects.toMatchObject({ code: 'FORBIDDEN' })
				await expect(callRpc(outsider.ws, 'demos/denials/appendEntry', ['globex', 'not mine'])).rejects.toMatchObject({ code: 'FORBIDDEN' })

				// Raw subscribe frames: the own log is held, the other org's log is
				// refused in this tenant's form and in another tenant's.
				const subscribe = (topic, ref) => control(outsider, { type: 'subscribe', topic, ref }, (e) => e?.ref === ref && (e.type === 'subscribed' || e.type === 'subscribe-denied'))
				expect((await subscribe(wireTopic(tenant, 'audit:acme'), 'own')).type).toBe('subscribed')
				expect((await subscribe(wireTopic(tenant, 'audit:globex'), 'foreign')).type).toBe('subscribe-denied')
				expect((await subscribe(`@t/${otherTenant(tenant)}/audit:globex`, 'other-tenant')).type).toBe('subscribe-denied')
				expect((await subscribe(`@t/${tenant ?? 'acme'}/@t/globex/audit:globex`, 'nested')).type).toBe('subscribe-denied')

				// Resume names both logs with an epoch neither has, so a topic that
				// reaches the replay hook answers `rehydrate` before `resumed`.
				const ownWire = wireTopic(tenant, 'audit:acme')
				const foreignWire = wireTopic(tenant, 'audit:globex')
				const resumedAt = outsider.frames.length
				await control(outsider, {
					type: 'resume',
					sessionId: crypto.randomUUID(),
					lastSeenSeqs: { [ownWire]: 0, [foreignWire]: 0 },
					lastSeenEpochs: { [ownWire]: 999_999, [foreignWire]: 999_999 }
				}, (e) => e?.type === 'resumed')
				const resumed = envelopes(outsider.frames.slice(resumedAt))
				expect(resumed.some((e) => e?.topic === `__replay:${ownWire}` && e.event === 'rehydrate')).toBe(true)
				expect(resumed.filter((e) => e?.topic === `__replay:${foreignWire}` && e.event !== 'denied')).toEqual([])

				// Live delivery: the other org's write goes first, the outsider's
				// own write second; once the second has arrived, the first would have.
				await callRpc(writer.ws, 'demos/denials/appendEntry', ['globex', foreign[1]])
				await callRpc(outsider.ws, 'demos/denials/appendEntry', ['acme', own[1]])
				await expect.poll(() => outsider.frames.some((raw) => raw.includes(own[1])), { timeout: 10_000 }).toBe(true)
				for (const marker of foreign) expect(outsider.frames.filter((raw) => raw.includes(marker))).toEqual([])
			} finally {
				for (const ws of sockets) ws.terminate()
			}
		})
	}

	for (const tenant of [null, 'acme']) {
		test(`the members-only room refuses reads, presence and writes ${label(tenant)}`, async ({ playwright, baseURL }) => {
			const sockets = []
			try {
				const lobby = await connect(baseURL, await visitor(playwright, baseURL, { org: 'acme', tenant }), sockets)
				const guest = await connect(baseURL, await visitor(playwright, baseURL, { org: 'acme', tenant }), sockets)
				await callRpc(lobby.ws, 'demos/chat/chat/__rooms', [], { stream: true })

				const marker = `members-only-${crypto.randomUUID()}`
				await expect(callRpc(guest.ws, 'demos/chat/chat/__data', ['private'], { stream: true })).rejects.toMatchObject({ code: 'FORBIDDEN' })
				await expect(callRpc(guest.ws, 'demos/chat/chat/__presence', ['private'], { stream: true })).rejects.toMatchObject({ code: 'FORBIDDEN' })
				await expect(callRpc(guest.ws, 'demos/chat/sendMessage', ['private', marker])).rejects.toMatchObject({ code: 'FORBIDDEN' })
				const denied = await control(guest, { type: 'subscribe', topic: wireTopic(tenant, 'demos:chat:private'), ref: 'private' },
					(e) => e?.ref === 'private' && (e.type === 'subscribed' || e.type === 'subscribe-denied'))
				expect(denied.type).toBe('subscribe-denied')

				// An open room takes the same three calls, and the lobby sees the
				// guest arrive there: a room the guest had entered before would
				// have been announced first.
				const open = `e2e-gates-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
				const sentinel = `open-room-${crypto.randomUUID()}`
				await callRpc(guest.ws, 'demos/chat/chat/__data', [open], { stream: true })
				await callRpc(guest.ws, 'demos/chat/chat/__presence', [open], { stream: true })
				await expect(callRpc(guest.ws, 'demos/chat/sendMessage', [open, sentinel])).resolves.toMatchObject({ text: sentinel })
				await expect.poll(() => lobby.frames.some((raw) => raw.includes(`demos:chat:${open}`)), { timeout: 10_000 }).toBe(true)
				await expect.poll(() => guest.frames.some((raw) => raw.includes(sentinel)), { timeout: 10_000 }).toBe(true)
				expect(lobby.frames.filter((raw) => raw.includes('demos:chat:private'))).toEqual([])
			} finally {
				for (const ws of sockets) ws.terminate()
			}
		})
	}
})
