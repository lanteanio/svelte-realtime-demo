import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createTestServer } from 'svelte-adapter-uws/testing'
import {
	attachSession,
	sessionOf,
	createSessionRevocation,
	identityHash,
	RevocationError,
	REVOCATION_CLOSE_CODE,
	REVOCATION_REASON
} from '../../src/lib/server/session-revocation.js'

const ALICE = '11111111-1111-4111-8111-111111111111'
const BOB = '22222222-2222-4222-8222-222222222222'
const SESSION = 'AAAAAAAAAAAAAAAAAAAAAA'

/** A socket as the hooks see it; end() runs the close path like uWS does. */
function socket(revocation, userData) {
	const ws = {
		closed: null,
		getUserData() {
			if (this.closed) throw new Error('Invalid access of closed uWS.WebSocket')
			return userData
		},
		end(code, reason) {
			if (this.closed) throw new Error('Invalid access of closed uWS.WebSocket')
			revocation.untrack(this)
			this.closed = { code, reason }
		}
	}
	return ws
}

/**
 * @param {{
 *   revokeSession?: (...args: any[]) => Promise<number>,
 *   xadd?: (...args: any[]) => Promise<string>,
 *   now?: () => number,
 *   closeAfterMs?: number
 * }} [options]
 */
function setup({ revokeSession = async () => 1, xadd = async () => '1-0', now, closeAfterMs = 0 } = {}) {
	const calls = { revokeSession: [], xadd: [] }
	const revocation = createSessionRevocation({
		redis: { redis: { xadd: async (...args) => { calls.xadd.push(args); return xadd(...args) } }, duplicate() { throw new Error('no reader') } },
		streamKey: 'test:revocations',
		revokeSession: async (...args) => { calls.revokeSession.push(args); return revokeSession(...args) },
		closeAfterMs,
		...(now ? { now } : {})
	})
	const open = (userData) => {
		const ws = socket(revocation, userData)
		revocation.track(ws)
		return ws
	}
	return { revocation, calls, open }
}

const signedIn = (id, sessionId = SESSION) => attachSession({ id, name: 'Visitor', color: '#112233', org: 'acme', tenant: null }, sessionId)

test('the session slot stays out of JSON and key listings but survives a copy', () => {
	const identity = signedIn(ALICE)
	assert.equal(sessionOf(identity), SESSION)
	assert.deepEqual(Object.keys(identity), ['id', 'name', 'color', 'org', 'tenant'])
	assert.equal(JSON.stringify(identity).includes(SESSION), false)
	assert.equal(sessionOf({ ...identity }), SESSION)
	assert.equal(sessionOf({ id: ALICE }), null)
	assert.equal(sessionOf(null), null)
})

test('the adapter hands the socket the session slot upgrade() returned', async () => {
	const server = await createTestServer({
		handler: {
			upgrade: () => signedIn(ALICE),
			open(ws) { ws.send(JSON.stringify({ session: sessionOf(ws.getUserData()) })) }
		}
	})
	try {
		const client = new WebSocket(server.wsUrl)
		const frame = await new Promise((resolve, reject) => {
			client.once('error', reject)
			client.on('message', (raw) => {
				const parsed = JSON.parse(raw.toString())
				if ('session' in parsed) resolve(parsed)
			})
		})
		client.close()
		assert.deepEqual(frame, { session: SESSION })
	} finally {
		await server.close()
	}
})

test('revoking closes the identity\'s other sockets and keeps the caller answering only its own call', async () => {
	const { revocation, calls, open } = setup()
	const caller = open(signedIn(ALICE))
	const otherTab = open(signedIn(ALICE))
	const stranger = open(signedIn(BOB, 'BBBBBBBBBBBBBBBBBBBBBB'))

	await revocation.revoke(caller, { allow: ['demos/forget/forgetMe'] })

	assert.deepEqual(calls.revokeSession, [[SESSION, ALICE]])
	assert.deepEqual(otherTab.closed, { code: REVOCATION_CLOSE_CODE, reason: REVOCATION_REASON })
	assert.equal(caller.closed, null)
	assert.equal(stranger.closed, null)
	assert.equal(calls.xadd.length, 1)
	assert.equal(calls.xadd[0].includes(identityHash(ALICE)), true)
	assert.equal(calls.xadd[0].some((value) => String(value).includes(ALICE)), false, 'the stream never carries the id')

	assert.equal(revocation.refuses(caller, 'demos/forget/forgetMe'), false)
	assert.equal(revocation.refuses(caller, 'demos/forget/auditTraces'), true)
	assert.equal(revocation.refuses(caller), true, 'no subscribe or raw frame')
	assert.equal(revocation.refuses(stranger, 'demos/forget/auditTraces'), false)
	assert.equal(revocation.refuses(stranger), false)

	revocation.settle(caller, { close: true })
	assert.equal(caller.closed, null, 'the answer goes out first')
	await delay(5)
	assert.deepEqual(caller.closed, { code: REVOCATION_CLOSE_CODE, reason: REVOCATION_REASON })
})

test('a failed erasure leaves its socket open to retry and nothing else', async () => {
	const { revocation, open } = setup()
	const caller = open(signedIn(ALICE))
	await revocation.revoke(caller, { allow: ['forget'] })
	revocation.settle(caller)
	await delay(5)
	assert.equal(caller.closed, null)
	assert.equal(revocation.refuses(caller, 'forget'), false)
	assert.equal(revocation.refuses(caller, 'other'), true)
})

test('two sockets erasing one identity at once leave each other open until each settles', async () => {
	const { revocation, open } = setup()
	const first = open(signedIn(ALICE))
	const second = open(signedIn(ALICE))
	const idle = open(signedIn(ALICE))
	await Promise.all([revocation.revoke(first, { allow: ['forget'] }), revocation.revoke(second, { allow: ['forget'] })])
	assert.equal(first.closed, null)
	assert.equal(second.closed, null)
	assert.equal(idle.closed?.code, REVOCATION_CLOSE_CODE)
	revocation.settle(first, { close: true })
	revocation.settle(second, { close: true })
	await delay(5)
	assert.equal(first.closed?.code, REVOCATION_CLOSE_CODE)
	assert.equal(second.closed?.code, REVOCATION_CLOSE_CODE)
})

test('a retry in flight holds the close of an earlier erasure on the same socket', async () => {
	const { revocation, open } = setup({ closeAfterMs: 20 })
	const caller = open(signedIn(ALICE))
	await revocation.revoke(caller, { allow: ['forget'] })
	revocation.settle(caller, { close: true })
	await revocation.revoke(caller, { allow: ['forget'] })
	await delay(40)
	assert.equal(caller.closed, null, 'the retry has not answered yet')
	revocation.settle(caller)
	await delay(40)
	assert.equal(caller.closed?.code, REVOCATION_CLOSE_CODE, 'the earlier erasure still closes it')
})

test('a signed-in connection that does not name its session revokes nothing', async () => {
	const { revocation, calls, open } = setup()
	const caller = open({ id: ALICE, name: 'Visitor', color: '#112233', org: 'acme', tenant: null })
	const otherTab = open(signedIn(ALICE))

	await assert.rejects(revocation.revoke(caller, { allow: ['x'] }), RevocationError)
	assert.deepEqual(calls.revokeSession, [])
	assert.deepEqual(calls.xadd, [])
	assert.equal(otherTab.closed, null)
	assert.equal(revocation.refuses(caller, 'y'), true, 'the caller stays inert')
})

test('a session known to name another identity revokes no other socket', async () => {
	const { revocation, calls, open } = setup({ revokeSession: async () => -1 })
	const caller = open(signedIn(ALICE))
	const otherTab = open(signedIn(ALICE))
	await assert.rejects(revocation.revoke(caller), RevocationError)
	assert.equal(otherTab.closed, null)
	assert.deepEqual(calls.xadd, [])
})

test('an unconfirmed deletion confines known sockets and requires a confirmed retry', async () => {
	let attempts = 0
	const { revocation, calls, open } = setup({ revokeSession: async () => {
		if (++attempts === 1) throw new Error('lost acknowledgement')
		return 0
	} })
	const caller = open(signedIn(ALICE))
	const otherTab = open(signedIn(ALICE))
	const stranger = open(signedIn(BOB, 'BBBBBBBBBBBBBBBBBBBBBB'))
	await assert.rejects(revocation.revoke(caller, { allow: ['forget'] }), RevocationError)
	assert.equal(otherTab.closed?.code, REVOCATION_CLOSE_CODE)
	assert.equal(stranger.closed, null)
	assert.equal(calls.xadd.length, 1)
	assert.equal(revocation.refuses(caller, 'write'), true)
	revocation.settle(caller)
	await revocation.revoke(caller, { allow: ['forget'] })
	assert.equal(attempts, 2)
	assert.equal(calls.xadd.length, 2)
	revocation.settle(caller, { close: true })
})

test('an unreachable stream fails the revocation after the local closes', async () => {
	const { revocation, open } = setup({ xadd: async () => { throw new Error('connection closed') } })
	const caller = open(signedIn(ALICE))
	const otherTab = open(signedIn(ALICE))
	await assert.rejects(revocation.revoke(caller), RevocationError)
	assert.equal(otherTab.closed?.code, REVOCATION_CLOSE_CODE)
})

test('a connection-local identity confines its socket without creating a shared revocation record', async () => {
	const { revocation, calls, open } = setup()
	const caller = open({ id: ALICE, name: 'Visitor', color: '#112233', org: 'acme', tenant: null, anonymous: true })
	await revocation.revoke(caller)
	assert.deepEqual(calls.revokeSession, [])
	assert.equal(calls.xadd.length, 0)
	assert.equal(revocation.refuses(caller, 'demos/forget/leaveTraces'), true)
})

test('repeating a revocation is safe', async () => {
	let present = 1
	const { revocation, calls, open } = setup({ revokeSession: async () => { const was = present; present = 0; return was } })
	const caller = open(signedIn(ALICE))
	await revocation.revoke(caller, { allow: ['f'] })
	await revocation.revoke(caller, { allow: ['f'] })
	assert.equal(calls.revokeSession.length, 2)
	assert.equal(calls.xadd.length, 2)
	assert.equal(caller.closed, null)
})

test('a socket that opens just after its identity was revoked is closed on open', async () => {
	let clock = 1_000_000
	const { revocation, open } = setup({ now: () => clock })
	const caller = open(signedIn(ALICE))
	await revocation.revoke(caller)

	const late = socket(revocation, signedIn(ALICE))
	assert.equal(revocation.track(late), false)
	assert.equal(late.closed?.code, REVOCATION_CLOSE_CODE)

	clock += 61_000
	const fresh = socket(revocation, signedIn(ALICE))
	assert.equal(revocation.track(fresh), true)
	assert.equal(fresh.closed, null)
})
