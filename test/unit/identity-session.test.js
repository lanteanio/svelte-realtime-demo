import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { availability, hashes } from '../fixtures/identity-redis.js'
import { rpcBudgetKey, sourceAddressBucket, sourceDigestOf } from '../../src/lib/server/rpc-budget-key.js'
import { attachSession, sessionOf } from '../../src/lib/server/session-revocation.js'
import { createSourceCapacity } from '../../src/lib/server/ws-source-capacity.js'

// Keep the production session implementation and replace only Redis transport.
const aliases = {
	'$lib/server/redis': new URL('../fixtures/identity-redis.js', import.meta.url).href,
	'$lib/server/redis-breakers': new URL('../../src/lib/server/redis-breakers.js', import.meta.url).href,
	'$lib/server/env-int': new URL('../../src/lib/server/env-int.js', import.meta.url).href,
	'$lib/server/session-admission': new URL('../../src/lib/server/session-admission.js', import.meta.url).href,
	'$lib/server/session-revocation': new URL('../../src/lib/server/session-revocation.js', import.meta.url).href,
	'$lib/server/orgs': new URL('../../src/lib/server/orgs.js', import.meta.url).href,
	'$lib/server/tenants': new URL('../../src/lib/server/tenants.js', import.meta.url).href,
	'$lib/names': new URL('../../src/lib/names.js', import.meta.url).href
}
const hooks = registerHooks({ resolve(specifier, context, next) {
	return aliases[specifier] ? { url: aliases[specifier], shortCircuit: true } : next(specifier, context)
} })
let sessions
try { sessions = await import('../../src/lib/server/identity-session.js') }
finally { hooks.deregister() }

const profile = { name: 'Quiet Visitor', color: '#aabbcc', org: 'globex' }

test('legacy migration extracts profile hints without an identity or tenant', () => {
	const legacy = { id: randomUUID(), ...profile, tenant: 'globex', sessionId: 'attacker' }
	assert.deepEqual(sessions.tryParseLegacyJsonCookie(JSON.stringify(legacy)), profile)
	for (const raw of [null, 'invalid', '{}', JSON.stringify({ ...legacy, id: 'invalid' }), JSON.stringify({ ...legacy, color: 'red' })]) {
		assert.equal(sessions.tryParseLegacyJsonCookie(raw), null)
	}
})

test('session creation ignores a supplied identity ID and persists its own ID', async () => {
	const victim = randomUUID()
	const untrustedProfile = { id: victim, ...profile }
	const first = await sessions.createSession(untrustedProfile)
	const second = await sessions.createSession(untrustedProfile)
	assert.notEqual(first.identity.id, victim)
	assert.notEqual(second.identity.id, victim)
	assert.notEqual(first.identity.id, second.identity.id)
	assert.match(first.identity.id, /^[0-9a-f-]{36}$/)
	assert.match(first.sessionId, /^[A-Za-z0-9_-]{22}$/)
	assert.notEqual(first.sessionId, second.sessionId)
	assert.deepEqual(first.identity, { id: first.identity.id, ...profile, tenant: null })
	assert.deepEqual(await sessions.lookupSession(first.sessionId), first.identity)
	assert.deepEqual(await sessions.lookupSession(first.sessionId), first.identity)
	assert.equal(hashes.get(`test:identity-session:${first.sessionId}`).id, first.identity.id)
})

test('an unavailable session store cannot turn a legacy hint into a victim identity', async () => {
	const victim = randomUUID()
	const untrustedProfile = { id: victim, ...profile }
	availability.failed = true
	try {
		const result = await sessions.createSession(untrustedProfile)
		assert.notEqual(result.identity.id, victim)
		assert.equal(result.sessionId, null)
		assert.deepEqual(result.identity, { id: result.identity.id, ...profile, tenant: null })
		assert.equal(hashes.has(`test:identity-session:${result.sessionId}`), false)
	} finally { availability.failed = false }
})

test('a full session store creates no bearer or persistent identity', async () => {
	const before = new Map(hashes)
	availability.full = true
	try {
		const result = await sessions.createSession(profile)
		assert.equal(result.sessionId, null)
		assert.match(result.identity.id, /^[0-9a-f-]{36}$/)
		assert.deepEqual(hashes, before)
	} finally { availability.full = false }
})

// Execute the upgrade export from the actual hook file with the real session
// implementation. The rest of the hook module boots unrelated infrastructure.
const hookSource = readFileSync(new URL('../../src/hooks.ws.js', import.meta.url), 'utf8')
const upgradeSource = hookSource.match(/export async function upgrade\([^]*?^}/m)?.[0]
assert.ok(upgradeSource, 'upgrade export must be present')
const upgradeRefusalReasons = []
const sourceCapacity = createSourceCapacity(1)
const sourceCapacityRefusal = Symbol('source capacity refusal')
const upgrade = runInNewContext(`(${upgradeSource.replace('export ', '')})`, {
	...sessions,
	attachSession,
	sourceAddressBucket,
	sourceCapacity,
	sourceCapacityRefusal,
	env: {},
	evaluateUpgradeOrigin: () => ({ allowed: true }),
	upgradeRefusals: { inc(labels) { upgradeRefusalReasons.push(labels?.reason) } },
	upgradeOriginPolicy: () => ({})
})

test('cookie-less and legacy upgrades leave no stored sessions or mutated cookies', async () => {
	const before = new Map(hashes)
	const victim = randomUUID()
	const legacy = JSON.stringify({ id: victim, ...profile, tenant: 'globex' })
	const ids = new Set()
	const budgets = new Set()
	for (const raw of [undefined, '', 'invalid', legacy, 'A'.repeat(22)]) {
		for (let i = 0; i < 20; i++) {
			const cookies = raw === undefined ? {} : { identity: raw }
			const original = { ...cookies }
			const identity = await upgrade({ headers: {}, cookies, remoteAddress: '192.0.2.1' })
			assert.deepEqual(cookies, original)
			assert.match(identity.id, /^[0-9a-f-]{36}$/)
			assert.notEqual(identity.id, victim)
			assert.equal(identity.tenant, null)
			assert.equal(identity.anonymous, true)
			assert.equal(sessionOf(identity), null, 'a connection-local identity names no session')
			if (raw === legacy) assert.deepEqual(Object.fromEntries(Object.entries(identity)), { id: identity.id, ...profile, tenant: null, anonymous: true })
			ids.add(identity.id)
			budgets.add(rpcBudgetKey({ getUserData: () => ({ ...identity, remoteAddress: '192.0.2.1' }) }))
		}
	}
	assert.equal(ids.size, 100)
	assert.equal(budgets.size, 1)
	assert.deepEqual(hashes, before)
})

test('an upgrade with an HTTP-issued session retains its stored identity', async () => {
	const session = await sessions.createSession(profile)
	const before = new Map(hashes)
	const cookies = Object.freeze({ identity: session.sessionId })
	for (let i = 0; i < 2; i++) {
		const upgraded = await upgrade({ headers: {}, cookies, remoteAddress: '192.0.2.1' })
		assert.deepEqual(Object.fromEntries(Object.entries(upgraded)), session.identity)
		assert.equal(sessionOf(upgraded), session.sessionId, 'the socket keeps the session it was read from')
		assert.match(sourceDigestOf(upgraded) ?? '', /^[0-9a-f]{64}$/, 'the socket keeps the peer source digest')
		assert.equal(rpcBudgetKey({ getUserData: () => ({ ...upgraded }) }), `user:${session.identity.id}`)
	}
	assert.deepEqual(hashes, before)
})

test('an uncertain stored bearer is preserved by HTTP and cannot upgrade as a different visitor', async () => {
	const session = await sessions.createSession(profile)
	const layoutText = readFileSync(new URL('../../src/routes/+layout.server.js', import.meta.url), 'utf8')
	const loadSource = layoutText.match(/export async function load\([^]*?^}/m)?.[0]
	assert.ok(loadSource)
	const layout = runInNewContext('(' + loadSource.replace('export ', '') + ')', {
		...sessions, fieldPerformanceEnabled: () => false,
		createSession: () => assert.fail('an uncertain existing session must not be replaced')
	})
	const cookies = { get: () => session.sessionId, set: () => assert.fail('the existing bearer must survive a read failure') }
	availability.failed = true
	try {
		const rendered = await layout({ cookies })
		assert.notEqual(rendered.identity.id, session.identity.id)
		assert.equal(await upgrade({ headers: {}, cookies: { identity: session.sessionId } }), false)
	} finally { availability.failed = false }
	const recovered = await upgrade({ headers: {}, cookies: { identity: session.sessionId } })
	assert.equal(recovered.id, session.identity.id)
	assert.equal(sessionOf(recovered), session.sessionId)
})

test('a missing source credential refuses a new anonymous upgrade', async () => {
	availability.failed = true
	try {
		assert.equal(await upgrade({ headers: {}, cookies: {}, remoteAddress: '192.0.2.1' }), false)
	} finally { availability.failed = false }
})

test('a source credential failure after session lookup refuses the upgrade with session_unavailable', async () => {
	const session = await sessions.createSession(profile)
	upgradeRefusalReasons.length = 0
	availability.sourceFailed = true
	try {
		assert.equal(await upgrade({ headers: {}, cookies: { identity: session.sessionId }, remoteAddress: '192.0.2.1' }), false)
		assert.deepEqual(upgradeRefusalReasons, ['session_unavailable'])
	} finally { availability.sourceFailed = false }
})

test('a full source share refuses an otherwise valid upgrade before session lookup', async () => {
	const remoteAddress = '192.0.2.1'
	const session = await sessions.createSession(profile)
	const socket = {}
	assert.equal(sourceCapacity.open(socket, sourceAddressBucket(remoteAddress, {})), true)
	upgradeRefusalReasons.length = 0
	availability.failed = true
	try {
		const denial = await upgrade({ headers: {}, cookies: { identity: session.sessionId }, remoteAddress })
		assert.equal(denial[sourceCapacityRefusal], true)
		assert.equal(denial.id, undefined)
		assert.deepEqual(upgradeRefusalReasons, [], 'the open hook records the refusal when it sends the close frame')
	} finally {
		availability.failed = false
		sourceCapacity.close(socket)
	}
	const replacement = await upgrade({ headers: {}, cookies: { identity: session.sessionId }, remoteAddress })
	assert.equal(replacement.id, session.identity.id)
})

test('HTTP issuance uses the unknown source when the adapter cannot resolve the peer address', async () => {
	const source = readFileSync(new URL('../../src/routes/+layout.server.js', import.meta.url), 'utf8')
	const load = source.match(/export async function load\([^]*?^}/m)?.[0]
	assert.ok(load)
	const peers = []
	const cookieWrites = []
	const run = runInNewContext('(' + load.replace('export ', '') + ')', {
		fieldPerformanceEnabled: () => false,
		lookupSession: async () => null,
		tryParseLegacyJsonCookie: () => null,
		COOKIE_OPTS: {},
		createSession: async (profile, peer) => {
			peers.push(peer)
			return sessions.createSession(profile, peer)
		}
	})
	const response = await run({
		cookies: { get: () => undefined, set: (name) => cookieWrites.push(name) },
		getClientAddress() { throw Error('address header missing') }
	})
	assert.deepEqual(peers, [''])
	assert.deepEqual(cookieWrites, ['identity'])
	assert.ok(response.identity.id)
})
