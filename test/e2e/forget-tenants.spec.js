import { test, expect } from '@playwright/test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { callRpc } from './ws-rpc.js'
import { connect, visitor } from './visitor-sockets.js'

// Forget me erases the identity in every scope, whichever tenant the calling
// session carries. One identity leaves traces under no tenant, Acme and
// Globex (switching its session's tenant between connections, as
// /demos/tenants does), then erases itself from one of them. What is read
// back, straight from the harness Redis:
// - the identity's trace log,
// - the forget draft's cached result and its per-scope owner index (the
//   framework's idempotency state, one index key per scope),
// - its membership in the privacy demo's round sets.
// A second identity with the same traces under Acme must keep all of them.
// Other surfaces (presence, push) are not looked at here: their entries go
// with the sockets the erasure closes.

test.skip(process.env.LOCAL_E2E !== '1', 'reads the local harness Redis')

const SCOPES = [null, 'acme', 'globex']
const label = (tenant) => tenant ?? 'no tenant'

function harnessRedis() {
	const raw = process.env.REDIS_URL
	if (!raw || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(raw).hostname)) throw new Error('loopback Redis required')
	return createRedisClient({ url: raw, autoShutdown: false }).redis
}

async function switchTenant(request, baseURL, cookie, tenant) {
	const response = await request.post(new URL('/api/demos/set-tenant', baseURL).href, { headers: { Cookie: cookie }, data: { tenant } })
	expect(response.status()).toBe(200)
}

/** Leave the forget demo's traces, its draft and a mood, from a socket of `tenant`. */
async function leaveEverything(request, baseURL, cookie, tenant, sockets) {
	await switchTenant(request, baseURL, cookie, tenant)
	const socket = await connect(baseURL, cookie, sockets)
	await callRpc(socket.ws, 'demos/forget/leaveTraces', [])
	await callRpc(socket.ws, 'demos/forget/saveDraft', [])
	await callRpc(socket.ws, 'demos/privacy/submitMood', [4])
	socket.ws.close()
	await socket.closed
}

async function identityOf(redis, cookie) {
	const id = await redis.hget(`identity-session:${cookie.slice('identity='.length)}`, 'id')
	expect(id).toMatch(/^[0-9a-f-]{36}$/)
	return id
}

async function stateOf(redis, id) {
	const draftKeys = (await redis.keys('demos:forget:idemp:*')).filter((key) => key.includes(id))
	let rounds = 0
	for (const key of await redis.keys('demos:privacy:contributors:*')) rounds += await redis.sismember(key, id)
	return {
		log: await redis.llen(`demos:forget:log:${id}`),
		draftScopes: SCOPES.filter((tenant) => draftKeys.includes(`demos:forget:idemp:byuser:v2\0${tenant ?? ''}\0${id}`)),
		draftKeys: draftKeys.length,
		rounds
	}
}

test.describe('forget me erases every tenant scope', () => {
	for (const from of SCOPES) {
		test(`one erasure from ${label(from)} clears the identity under every tenant`, async ({ request, playwright, baseURL }) => {
			const redis = harnessRedis()
			const sockets = []
			try {
				const cookie = await visitor(playwright, baseURL)
				const strangerCookie = await visitor(playwright, baseURL, { tenant: 'acme' })
				const id = await identityOf(redis, cookie)
				const stranger = await identityOf(redis, strangerCookie)
				for (const tenant of SCOPES) await leaveEverything(request, baseURL, cookie, tenant, sockets)
				await leaveEverything(request, baseURL, strangerCookie, 'acme', sockets)

				const before = await stateOf(redis, id)
				expect(before.log).toBe(9)
				expect(before.draftScopes).toEqual(SCOPES)
				expect(before.rounds).toBeGreaterThan(0)

				await switchTenant(request, baseURL, cookie, from)
				const caller = await connect(baseURL, cookie, sockets)
				const result = await callRpc(caller.ws, 'demos/forget/forgetMe', [])
				expect(result.ok).toBe(true)
				expect(await stateOf(redis, id)).toEqual({ log: 0, draftScopes: [], draftKeys: 0, rounds: 0 })
				expect(result.scopes.map((scope) => scope.tenantId)).toEqual(SCOPES)
				expect(result.surfaces.appDemoLog).toBe(9)
				expect(result.surfaces.privacyRound).toBeGreaterThan(0)

				// Positive control: the other identity keeps everything it left.
				const kept = await stateOf(redis, stranger)
				expect(kept.log).toBe(3)
				expect(kept.draftScopes).toEqual(['acme'])
				expect(kept.rounds).toBeGreaterThan(0)
			} finally {
				for (const ws of sockets) ws.terminate()
				await redis.quit()
			}
		})
	}
})
