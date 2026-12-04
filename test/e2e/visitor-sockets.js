import { expect } from '@playwright/test'
import { WebSocket } from 'ws'
import { toWebSocketURL, toHandshakeOrigin } from '../../scripts/test-target.mjs'

/**
 * A fresh visitor: one page load issues the identity cookie, then the org and
 * tenant are set on that session. Returns the `identity=<session id>` cookie.
 *
 * @param {import('@playwright/test').PlaywrightWorkerArgs['playwright']} playwright
 * @param {string} baseURL
 * @param {{ org?: 'acme' | 'globex', tenant?: 'acme' | 'globex' | null }} [session]
 */
export async function visitor(playwright, baseURL, { org, tenant } = {}) {
	const api = await playwright.request.newContext()
	try {
		const page = await api.get(new URL('/__data.json', baseURL).href)
		expect(page.status()).toBe(200)
		const cookie = issuedIdentityCookie(page.headers()['set-cookie'])
		expect(cookie, 'the page issues an identity cookie').toMatch(/^identity=[A-Za-z0-9_-]{22}$/)
		const changes = [...(org ? [['/api/demos/set-org', { org }]] : []), ...(tenant !== undefined ? [['/api/demos/set-tenant', { tenant }]] : [])]
		for (const [path, body] of changes) {
			const response = await api.post(new URL(path, baseURL).href, { headers: { Cookie: cookie }, data: body })
			expect(response.status(), `${path} ${await response.text()}`).toBe(200)
		}
		return cookie
	} finally {
		await api.dispose()
	}
}

/** The `identity=<value>` pair from a Set-Cookie header, or undefined. */
export function issuedIdentityCookie(setCookie) {
	return [setCookie ?? ''].flat().join('\n').split('\n').find((line) => line.startsWith('identity='))?.split(';', 1)[0]
}

/**
 * Open a socket with `cookie`. Every text frame lands in `frames`; `closed`
 * resolves with the close code and reason.
 *
 * @param {string} baseURL
 * @param {string} cookie
 * @param {WebSocket[]} sockets collects the socket for cleanup
 * @param {{ localAddress?: string }} [options]
 */
export async function connect(baseURL, cookie, sockets, { localAddress } = {}) {
	const address = toWebSocketURL(baseURL)
	const ws = new WebSocket(address, { localAddress, origin: toHandshakeOrigin(address), ...(cookie ? { headers: { Cookie: cookie } } : {}), handshakeTimeout: 10_000 })
	sockets.push(ws)
	/** @type {string[]} */
	const frames = []
	ws.on('message', (raw) => frames.push(raw.toString()))
	/** @type {Promise<{ code: number, reason: string }>} */
	const closed = new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })))
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
	return { ws, frames, closed }
}

/** Every JSON frame received so far, with batch envelopes unpacked. */
export function envelopes(frames) {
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
export async function control(socket, frame, match) {
	const seen = socket.frames.length
	socket.ws.send(JSON.stringify(frame))
	let found
	await expect.poll(() => (found = envelopes(socket.frames.slice(seen)).find(match)), { timeout: 10_000 }).toBeTruthy()
	return found
}

/** Raw subscribe frame; resolves to 'subscribed' or 'subscribe-denied'. */
export async function rawSubscribe(socket, topic, ref) {
	const answer = await control(socket, { type: 'subscribe', topic, ref }, (e) => e?.ref === ref && (e.type === 'subscribed' || e.type === 'subscribe-denied'))
	return answer.type
}
