import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseAst } from 'vite'
import { LiveError } from 'svelte-realtime/server'
import { forgetCouponHolder, HOLDERS_KEY } from '../../src/lib/server/flash-coupons.js'
import { forgetSeller } from '../../src/lib/server/auction-lots.js'
import { eraseIdentity } from '../../src/lib/server/forget-cascade.js'
import { TRACE_SOURCE_FULL } from '../../src/lib/server/forget-traces.js'
import { attachSourceDigest, sourceDigestOf } from '../../src/lib/server/rpc-budget-key.js'
import { attachSession, sessionOf } from '../../src/lib/server/session-revocation.js'
import { DEMO_TENANTS } from '../../src/lib/server/tenants.js'

const USER = '11111111-1111-4111-8111-111111111111'

// forgetMe as declared in src/live/demos/forget.js, with recording stand-ins
// for Redis, live.forget and the revocation it must run first. The cascade
// and the tenant list are the real modules.
/** @param {{ revoke: () => Promise<void>, failScope?: (tenantId: string | null) => boolean, failCoupon?: () => boolean, failIssue?: () => boolean }} options */
function forgetMeWith({ revoke, failScope = (_tenantId) => false, failCoupon = () => false, failIssue = () => false }) {
	const source = readFileSync(new URL('../../src/live/demos/forget.js', import.meta.url), 'utf8')
	const nodes = (/** @type {any} */ (parseAst(source))).body
	const declared = (name) => nodes.map((node) => node.type === 'ExportNamedDeclaration' ? node.declaration : node)
		.find((node) => (node?.type === 'VariableDeclaration' && node.declarations.some((d) => d.id?.name === name))
			|| (node?.type === 'FunctionDeclaration' && node.id?.name === name))
	const bodies = ['FORGET_RPC', 'FORGET_SCOPES', 'APP_FAMILIES', 'onForget', 'requireSubject', 'erasureTokens', 'forgetMe'].map((name) => {
		const declaration = declared(name)
		assert.ok(declaration, `forget.js declares ${name}`)
		return source.slice(declaration.start, declaration.end)
	}).join('\n')
	const calls = []
	const forgetOptions = []
	let issued = 0
	const aggregateGenerations = {
		issueErasure: async () => {
			calls.push(['issueErasure'])
			if (failIssue()) throw new Error('generation store unavailable')
			return { namespace: 'svelte-realtime-demo', sequence: String(++issued) }
		}
	}
	const live = Object.assign((fn) => fn, {
		forget: async (userId, options) => {
			calls.push(['live.forget', userId, options.tenantId])
			forgetOptions.push({ scope: options.scope, aggregateErasure: options.aggregateErasure })
			if (failScope(options.tenantId)) throw new LiveError('FORGET_STORE_FAILED', 'store down')
			return { ok: true, at: 1, rowsAffected: 2, surfaces: { push: 2 } }
		}
	})
	const redis = { redis: {
		srem: async (key, userId) => {
			calls.push(['srem', key, userId])
			if (failCoupon()) throw new Error('coupon store unavailable')
			return 1
		},
		eval: async (_script, keyCount, ...args) => { calls.push(['forgetSeller', args[keyCount - 1]]); return [1, []] }
	} }
	const eraseTraceLog = async (client, userId) => { calls.push(['eraseTraceLog', userId]); return 3 }
	const forgetRoundContributor = async (client, userId) => { calls.push(['forgetRoundContributor', userId]); return 1 }
	const createChatRooms = () => ({ detach: async (userId) => { calls.push(['detachChatOwner', userId]); return 1 } })
	const sessionRevocation = {
		revoke: async (ws, options) => { calls.push(['revoke', options.allow]); return revoke() },
		settle: (ws, options) => { calls.push(['settle', options]) }
	}
	const forgetMe = new Function(
		'live', 'LiveError', 'redis', 'sessionRevocation', 'eraseIdentity', 'eraseTraceLog', 'forgetRoundContributor', 'forgetCouponHolder', 'forgetSeller', 'forgetBoardCapacityOwner', 'createChatRooms', 'DEMO_TENANTS', 'aggregateGenerations',
		`${bodies}; return forgetMe`
	)(live, LiveError, redis, sessionRevocation, eraseIdentity, eraseTraceLog, forgetRoundContributor, forgetCouponHolder, forgetSeller, async id => { assert.equal(id, USER); return 0 }, createChatRooms, DEMO_TENANTS, aggregateGenerations)
	const ctx = { ws: {}, user: { id: USER }, tenantId: 'acme' }
	return { run: (expectedIdentity = undefined) => forgetMe(ctx, expectedIdentity), calls, forgetOptions }
}

test('forgetMe erases nothing when access cannot be revoked, and keeps the socket for a retry', async () => {
	const { run, calls } = forgetMeWith({ revoke: async () => { throw new Error('the connection does not name its session') } })
	await assert.rejects(run(), (error) => error instanceof LiveError && error.code === 'FORGET_INCOMPLETE')
	assert.deepEqual(calls, [
		['revoke', ['demos/forget/forgetMe']],
		['settle', { close: false }]
	])
})

test('forgetMe revokes access first, erases the app families and every scope, then lets the socket close', async () => {
	const { run, calls } = forgetMeWith({ revoke: async () => {} })
	const result = await run()
	assert.deepEqual(calls, [
		['revoke', ['demos/forget/forgetMe']],
		['issueErasure'],
		['eraseTraceLog', USER],
		['detachChatOwner', USER],
		['srem', HOLDERS_KEY, USER],
		['forgetSeller', `demos:auctions:seller:${USER}`],
		['forgetRoundContributor', USER],
		// Every scope, whatever tenant the calling session carries (acme here).
		['live.forget', USER, null],
		['live.forget', USER, 'acme'],
		['live.forget', USER, 'globex'],
		['settle', { close: true }]
	])
	assert.deepEqual(result.surfaces, { boardCapacityOwner: 0, appDemoLog: 3, chatBudgetOwner: 1, flashCouponHolder: 1, auctionSeller: 1, privacyRound: 1, push: 6 })
	assert.equal(result.rowsAffected, 13)
	assert.deepEqual(result.scopes, [
		{ tenantId: null, rowsAffected: 2 }, { tenantId: 'acme', rowsAffected: 2 }, { tenantId: 'globex', rowsAffected: 2 }
	])
})

test('every scope is erased on the serving replica with one issued erasure token', async () => {
	const { run, forgetOptions } = forgetMeWith({ revoke: async () => {} })
	await run()
	const token = { namespace: 'svelte-realtime-demo', sequence: '1' }
	assert.deepEqual(forgetOptions, [null, 'acme', 'globex'].map(() => ({ scope: 'worker', aggregateErasure: token })))
})

test('an erasure token that cannot be issued erases nothing and keeps the socket for a retry', async () => {
	let down = true
	const { run, calls } = forgetMeWith({ revoke: async () => {}, failIssue: () => down })
	await assert.rejects(run(), { code: 'FORGET_INCOMPLETE', message: /did not issue an erasure token/ })
	assert.deepEqual(calls, [['revoke', ['demos/forget/forgetMe']], ['issueErasure'], ['settle', { close: false }]])
	down = false
	assert.equal((await run()).ok, true)
})

test('a scope that fails keeps the socket open, and the retry on it finishes the erasure', async () => {
	let down = true
	const { run, calls, forgetOptions } = forgetMeWith({ revoke: async () => {}, failScope: (tenantId) => down && tenantId === 'globex' })
	const error = await run().then(() => /** @type {any} */ (null), (e) => /** @type {any} */ (e))
	assert.equal(error?.code, 'FORGET_INCOMPLETE')
	assert.match(error.message, /framework state for globex/)
	assert.deepEqual(error.details.left.scopes, [{ tenantId: 'globex', code: 'FORGET_STORE_FAILED' }])
	assert.deepEqual(calls.at(-1), ['settle', { close: false }])

	down = false
	calls.length = 0
	const result = await run()
	assert.equal(result.ok, true)
	assert.deepEqual(calls.at(-1), ['settle', { close: true }])
	assert.deepEqual(calls.filter(([name]) => name === 'live.forget').map(([, , tenantId]) => tenantId), [null, 'acme', 'globex'])
	// The retry finishes the same erasure: no second token.
	assert.equal(calls.filter(([name]) => name === 'issueErasure').length, 0)
	assert.deepEqual(new Set(forgetOptions.map(({ aggregateErasure }) => aggregateErasure.sequence)), new Set(['1']))
})

test('a coupon erasure failure reports the pending family and permits another attempt', async () => {
	let down = true
	const { run, calls } = forgetMeWith({ revoke: async () => {}, failCoupon: () => down })
	await assert.rejects(run(), error => {
		assert.ok(error instanceof LiveError)
		assert.equal(error.code, 'FORGET_INCOMPLETE')
		const details = /** @type {{ left: { app: string[] }, erased: { app: Record<string, number> } }} */ (error.details)
		assert.deepEqual(details.left.app, ['flashCouponHolder'])
		assert.equal(details.erased.app.auctionSeller, 1)
		return true
	})
	assert.deepEqual(calls.at(-1), ['settle', { close: false }])
	down = false
	assert.equal((await run()).surfaces.flashCouponHolder, 1)
	assert.deepEqual(calls.at(-1), ['settle', { close: true }])
})

test('a reconnected tab cannot complete an earlier erasure against its new visitor', async () => {
	const { run, calls } = forgetMeWith({ revoke: async () => {} })
	await assert.rejects(run('previous-visitor'), { code: 'IDENTITY_CHANGED', message: /different visitor, so nothing was erased\./ })
	assert.deepEqual(calls, [])
})

// One RPC as declared in src/live/demos/forget.js, preceded by its subject
// check, with the given bindings standing in for its imports.
function forgetRpc(name, bindings) {
	const source = readFileSync(new URL('../../src/live/demos/forget.js', import.meta.url), 'utf8')
	const nodes = (/** @type {any} */ (parseAst(source))).body
	const declaration = nodes.map((node) => node.type === 'ExportNamedDeclaration' ? node.declaration : node)
		.find((node) => node?.type === 'VariableDeclaration' && node.declarations.some((d) => d.id?.name === name))
	assert.ok(declaration, `forget.js declares ${name}`)
	const guard = nodes.find((node) => node.type === 'FunctionDeclaration' && node.id?.name === 'requireSubject')
	assert.ok(guard, 'forget.js declares requireSubject')
	return new Function(
		'LiveError', ...Object.keys(bindings),
		`${source.slice(guard.start, guard.end)}; ${source.slice(declaration.start, declaration.end)}; return ${name}`
	)(LiveError, ...Object.values(bindings))
}

function leaveTracesWith(status) {
	const appended = []
	let refusals = 0
	const leaveTraces = forgetRpc('leaveTraces', {
		live: (fn) => fn,
		sessionOf,
		identitySessionKey: (sid) => `identity-session:${sid}`,
		sessionRevocation: { refuses: () => false },
		traceStore: { append: async (...args) => { appended.push(args); return { status, total: 3 } } },
		sourceDigestOf,
		warmTraceStorage: () => {},
		recordTraceRefusal: () => { refusals++ },
		TRACE_SOURCE_FULL
	})
	const digest = 'a'.repeat(64)
	const visitor = attachSourceDigest(attachSession({ id: USER }, 'AAAAAAAAAAAAAAAAAAAAAA'), digest)
	return {
		call: (expectedIdentity = undefined) => leaveTraces({ user: { id: USER }, ws: { getUserData: () => visitor } }, expectedIdentity),
		appended,
		digest,
		refusals: () => refusals
	}
}

test('leaveTraces forwards the socket peer source digest to traceStore.append', async () => {
	const { call, appended, digest } = leaveTracesWith(1)
	const result = await call()
	assert.equal(result.ok, true)
	assert.equal(appended.length, 1)
	assert.equal(appended[0][0], USER)
	assert.equal(appended[0][1], 'identity-session:AAAAAAAAAAAAAAAAAAAAAA')
	assert.equal(appended[0][2].length, 3)
	assert.equal(appended[0][3], digest)
})

test('leaveTraces explains a source-share refusal separately from full storage', async () => {
	const sourceShare = leaveTracesWith(TRACE_SOURCE_FULL)
	await assert.rejects(sourceShare.call(), { code: 'SOURCE_FULL', message: /network address has used its share/ })
	assert.equal(sourceShare.refusals(), 1)
	const storage = leaveTracesWith(0)
	await assert.rejects(storage.call(), { code: 'FULL', message: /trace storage is full/ })
	assert.equal(storage.refusals(), 1)
})

test('leaveTraces writes nothing for a visitor other than the one the page shows', async () => {
	const { call, appended } = leaveTracesWith(1)
	await assert.rejects(call('previous-visitor'), { code: 'IDENTITY_CHANGED', message: /different visitor, so nothing was written\./ })
	assert.deepEqual(appended, [])
	assert.equal((await call(USER)).ok, true)
	assert.equal(appended.length, 1)
})

test('auditTraces counts nothing for a visitor other than the one the page shows', async () => {
	const counted = []
	const auditTraces = forgetRpc('auditTraces', {
		live: (fn) => fn,
		redis: { redis: { llen: async (key) => { counted.push(key); return 3 } } },
		traceLogKey: (userId) => `trace-log:${userId}`
	})
	const ctx = { user: { id: USER } }
	await assert.rejects(auditTraces(ctx, 'previous-visitor'), { code: 'IDENTITY_CHANGED', message: /different visitor, so nothing was counted\./ })
	assert.deepEqual(counted, [])
	assert.deepEqual(await auditTraces(ctx, USER), { appLog: 3 })
	assert.deepEqual(counted, [`trace-log:${USER}`])
})

test('saveDraft caches nothing for a visitor other than the one the page shows', async () => {
	const cached = []
	// The idempotency wrapper derives the slot from keyFrom before it runs the
	// handler and stores its result under that slot.
	const idempotent = (config, handler) => async (ctx, ...args) => {
		const key = config.keyFrom(ctx, ...args)
		const result = await handler(ctx, ...args)
		cached.push([key, result.by])
		return result
	}
	const saveDraft = forgetRpc('saveDraft', { live: { idempotent }, forgetDraftIdempotency: {} })
	const ctx = { user: { id: USER } }
	await assert.rejects(saveDraft(ctx, 'previous-visitor'), { code: 'IDENTITY_CHANGED', message: /different visitor, so nothing was written\./ })
	assert.deepEqual(cached, [])
	await saveDraft(ctx, USER)
	assert.deepEqual(cached, [[`demos:forget:draft:${USER}`, USER]])
})
