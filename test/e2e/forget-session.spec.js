import { test, expect } from '@playwright/test'
import { WebSocket } from 'ws'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { callRpc } from './ws-rpc.js'
import { connect, issuedIdentityCookie, rawSubscribe, visitor } from './visitor-sockets.js'

// Forget me ends the identity's access before it erases anything: the session
// behind the cookie is deleted with its capacity slot, every other socket that
// carries the identity is closed with the protocol revocation, and the caller's
// socket answers only the erasure until it closes too. Driven over raw sockets
// and plain HTTP, with the session store read straight from Redis.

test.skip(process.env.LOCAL_E2E !== '1', 'reads the local harness Redis')

const REVOKED = { code: 4403, reason: 'session_revoked' }

function harnessRedis() {
	const raw = process.env.REDIS_URL
	if (!raw || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(raw).hostname)) throw new Error('loopback Redis required')
	return createRedisClient({ url: raw, autoShutdown: false }).redis
}

const sessionOf = (cookie) => cookie.slice('identity='.length)

async function session(redis, cookie) {
	const sid = sessionOf(cookie)
	return {
		hash: await redis.exists(`identity-session:${sid}`),
		slot: await redis.zscore('identity-session-slots', sid)
	}
}

async function pageIdentity(request, baseURL, cookie) {
	const response = await request.get(new URL('/__data.json', baseURL).href, { headers: { Cookie: cookie } })
	expect(response.status()).toBe(200)
	const values = (await response.json()).nodes[0].data
	const fields = values[values[0].identity]
	return { id: values[fields.id], issued: issuedIdentityCookie(response.headers()['set-cookie']) }
}

const label = (tenant) => (tenant ? `with tenant ${tenant}` : 'without a tenant')

test.describe('forget me ends the session', () => {
	for (const tenant of [null, 'acme']) {
		test(`the session, its other sockets and the old cookie stop working ${label(tenant)}`, async ({ playwright, request, baseURL }) => {
			const redis = harnessRedis()
			const sockets = []
			try {
				const cookie = await visitor(playwright, baseURL, { tenant })
				const strangerCookie = await visitor(playwright, baseURL, { tenant })
				const caller = await connect(baseURL, cookie, sockets)
				const otherTab = await connect(baseURL, cookie, sockets)
				const stranger = await connect(baseURL, strangerCookie, sockets)
				const { id } = await callRpc(caller.ws, 'demos/chaos/myChaosState', [])
				await expect(callRpc(otherTab.ws, 'demos/chaos/myChaosState', [])).resolves.toMatchObject({ id })
				await callRpc(caller.ws, 'demos/forget/leaveTraces', [])
				expect(await session(redis, cookie)).toEqual({ hash: 1, slot: expect.any(String) })

				const result = await callRpc(caller.ws, 'demos/forget/forgetMe', [])
				expect(result).toMatchObject({ ok: true, surfaces: { appDemoLog: 3 } })

				// Until it closes, the caller answers nothing else.
				await expect(callRpc(caller.ws, 'demos/forget/auditTraces', [])).rejects.toMatchObject({ code: 'UNAUTHENTICATED' })
				expect(await rawSubscribe(caller, 'demos:chat:general', 'after')).toBe('subscribe-denied')
				expect(await otherTab.closed).toEqual(REVOKED)
				expect(await caller.closed).toEqual(REVOKED)
				expect(await session(redis, cookie)).toEqual({ hash: 0, slot: null })

				// Another visitor keeps its socket and its session.
				if (stranger.ws.readyState === WebSocket.CLOSED) {
					const { code, reason } = await stranger.closed
					throw new Error(`The other visitor's connection closed with ${code}: ${reason}`)
				}
				expect(stranger.ws.readyState).toBe(WebSocket.OPEN)
				await expect(callRpc(stranger.ws, 'demos/chaos/myChaosState', [])).resolves.toMatchObject({ id: expect.any(String) })
				expect((await session(redis, strangerCookie)).hash).toBe(1)

				// The old cookie resolves to someone new over HTTP and over a socket,
				// and cannot change the erased session.
				const page = await pageIdentity(request, baseURL, cookie)
				expect(page.id).not.toBe(id)
				expect(page.issued).toMatch(/^identity=[A-Za-z0-9_-]{22}$/)
				expect(page.issued).not.toBe(cookie)
				const reconnect = await connect(baseURL, cookie, sockets)
				const { id: socketId } = await callRpc(reconnect.ws, 'demos/chaos/myChaosState', [])
				expect(socketId).not.toBe(id)
				const setTenant = await request.post(new URL('/api/demos/set-tenant', baseURL).href, { headers: { Cookie: cookie }, data: { tenant: 'globex' } })
				expect(setTenant.status()).toBe(400)

				// The page drops the dead cookie; a live one is refused.
				const live = await request.delete(new URL('/demos/forget/session', baseURL).href, { headers: { Cookie: strangerCookie, Origin: new URL(baseURL).origin } })
				expect(live.status()).toBe(409)
				const dead = await request.delete(new URL('/demos/forget/session', baseURL).href, { headers: { Cookie: cookie, Origin: new URL(baseURL).origin } })
				expect(dead.status()).toBe(204)
				const expired = [dead.headers()['set-cookie'] ?? ''].flat().join('\n')
				expect(expired).toMatch(/^identity=;/m)
				expect(expired).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i)
			} finally {
				for (const ws of sockets) ws.terminate()
				await redis.quit()
			}
		})
	}

	test('concurrent and repeated erasure of one identity both end in a revoked session', async ({ playwright, baseURL }) => {
		const redis = harnessRedis()
		const sockets = []
		try {
			const cookie = await visitor(playwright, baseURL)
			const first = await connect(baseURL, cookie, sockets)
			const second = await connect(baseURL, cookie, sockets)
			const outcomes = await Promise.allSettled([
				callRpc(first.ws, 'demos/forget/forgetMe', []),
				callRpc(second.ws, 'demos/forget/forgetMe', [])
			])
			// Each call revokes the other socket, so a response can be lost with
			// its socket; at least one erasure answers, and none fails otherwise.
			expect(outcomes.some((outcome) => outcome.status === 'fulfilled' && outcome.value.ok === true)).toBe(true)
			for (const outcome of outcomes) {
				if (outcome.status === 'rejected') expect(outcome.reason.message).toMatch(/socket closed before its response/)
			}
			expect(await first.closed).toEqual(REVOKED)
			expect(await second.closed).toEqual(REVOKED)
			expect(await session(redis, cookie)).toEqual({ hash: 0, slot: null })

			// A repeat on a socket that is still closing answers again.
			const third = await connect(baseURL, await visitor(playwright, baseURL), sockets)
			const once = await callRpc(third.ws, 'demos/forget/forgetMe', [])
			const again = await callRpc(third.ws, 'demos/forget/forgetMe', [])
			expect(once.ok).toBe(true)
			expect(again.ok).toBe(true)
			expect(await third.closed).toEqual(REVOKED)
		} finally {
			for (const ws of sockets) ws.terminate()
			await redis.quit()
		}
	})
})
