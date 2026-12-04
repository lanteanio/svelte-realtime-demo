import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LiveError } from 'svelte-realtime/server'
import { eraseIdentity, mergeSurfaces } from '../../src/lib/server/forget-cascade.js'

const SCOPES = [null, 'acme', 'globex']

// The framework's surfaces as live.forget reports them for one scope.
const surfacesOf = (n) => ({
	push: n, presence: n, rateLimit: 0, idempotency: 1, smooth: 0, webhookDeadLetter: 0,
	aggregateCohorts: 2, durable: n + 1, ownerSuccessions: 1
})

const storeDown = () => new LiveError('FORGET_STORE_FAILED', 'store down')

/** @param {{ failScopes?: Map<string | null, Error>, failFamilies?: Set<string> }} [options] */
function parts({ failScopes = new Map(), failFamilies = new Set() } = {}) {
	/** @type {any[][]} */
	const calls = []
	/** @type {Array<[string, (userId: string) => Promise<number>]>} */
	const families = [['appDemoLog', 9], ['privacyRound', 1]].map(([name, count]) => [String(name), async (userId) => {
		calls.push([name, userId])
		if (failFamilies.has(String(name))) throw new Error(`${name} refused`)
		return Number(count)
	}])
	/** @param {string} userId @param {string | null} tenantId */
	const forget = async (userId, tenantId) => {
		calls.push(['forget', userId, tenantId])
		const failure = failScopes.get(tenantId)
		if (failure) throw failure
		const surfaces = surfacesOf(SCOPES.indexOf(tenantId) + 1)
		const rowsAffected = Object.entries(surfaces).reduce((sum, [name, count]) => name === 'ownerSuccessions' ? sum : sum + count, 0)
		return { ok: true, at: 1, rowsAffected, surfaces }
	}
	return { calls, families, forget }
}

test('every scope is erased and the counts merge into one audit', async () => {
	const { calls, families, forget } = parts()
	const result = await eraseIdentity('u-1', { families, scopes: SCOPES, forget })
	assert.deepEqual(calls, [
		['appDemoLog', 'u-1'], ['privacyRound', 'u-1'],
		['forget', 'u-1', null], ['forget', 'u-1', 'acme'], ['forget', 'u-1', 'globex']
	])
	assert.equal(result.ok, true)
	assert.deepEqual(result.scopes.map((scope) => scope.tenantId), SCOPES)
	// Per-tenant surfaces add up; the process-wide aggregate holders count once.
	assert.equal(result.surfaces.push, 1 + 2 + 3)
	assert.equal(result.surfaces.durable, 2 + 3 + 4)
	assert.equal(result.surfaces.aggregateCohorts, 2)
	assert.equal(result.surfaces.ownerSuccessions, 3)
	assert.equal(result.surfaces.appDemoLog, 9)
	assert.equal(result.surfaces.privacyRound, 1)
	const { ownerSuccessions: _announcements, ...rows } = result.surfaces
	assert.equal(result.rowsAffected, Object.values(rows).reduce((sum, count) => sum + count, 0))
})

/** @param {Promise<unknown>} run */
const rejection = (run) => run.then(() => /** @type {any} */ (null), (e) => /** @type {any} */ (e))

test('a failed scope answers FORGET_INCOMPLETE naming it, after every other part ran', async () => {
	const { calls, families, forget } = parts({ failScopes: new Map([['acme', storeDown()]]) })
	const error = await rejection(eraseIdentity('u-1', { families, scopes: SCOPES, forget }))
	assert.equal(error instanceof LiveError, true)
	assert.equal(error.code, 'FORGET_INCOMPLETE')
	assert.match(error.message, /Still to erase: framework state for acme\./)
	// globex comes after the failed scope and still ran.
	assert.deepEqual(calls.filter(([name]) => name === 'forget').map(([, , tenantId]) => tenantId), SCOPES)
	assert.deepEqual(error.details.left, { app: [], scopes: [{ tenantId: 'acme', code: 'FORGET_STORE_FAILED' }] })
	// What already happened is in the answer, not hidden by the failure.
	assert.deepEqual(error.details.erased.app, { appDemoLog: 9, privacyRound: 1 })
	assert.deepEqual(error.details.erased.scopes.map((scope) => scope.tenantId), [null, 'globex'])
	assert.equal(error.details.erased.scopes[1].surfaces.durable, 4)
})

test('a retry after a failed scope completes the erasure', async () => {
	const failScopes = new Map([['globex', storeDown()]])
	const { families, forget } = parts({ failScopes })
	await assert.rejects(eraseIdentity('u-1', { families, scopes: SCOPES, forget }), { code: 'FORGET_INCOMPLETE' })
	failScopes.clear()
	const result = await eraseIdentity('u-1', { families, scopes: SCOPES, forget })
	assert.equal(result.ok, true)
	assert.deepEqual(result.scopes.map((scope) => scope.tenantId), SCOPES)
})

test('a failed app family is named while the framework scopes still run', async () => {
	const { calls, families, forget } = parts({ failFamilies: new Set(['appDemoLog']) })
	/** @type {Array<{ family: string, message: string }>} */
	const reported = []
	const error = await rejection(eraseIdentity('u-1', {
		families,
		scopes: SCOPES,
		forget,
		onError: (family, cause) => reported.push({ family, message: cause instanceof Error ? cause.message : String(cause) })
	}))
	assert.equal(error?.code, 'FORGET_INCOMPLETE')
	assert.deepEqual(error.details.left, { app: ['appDemoLog'], scopes: [] })
	assert.deepEqual(error.details.erased.app, { privacyRound: 1 })
	assert.equal(calls.filter(([name]) => name === 'forget').length, 3)
	assert.deepEqual(reported, [{ family: 'appDemoLog', message: 'appDemoLog refused' }])
})

test('a family that reports no count is not taken as erased', async () => {
	/** @type {Array<[string, (userId: string) => Promise<number>]>} */
	const families = [['appDemoLog', async () => /** @type {any} */ (undefined)]]
	const forget = async () => ({ rowsAffected: 0, surfaces: {} })
	const reported = []
	const error = await rejection(eraseIdentity('u-1', {
		families,
		scopes: [null],
		forget,
		onError: (family) => reported.push(family)
	}))
	assert.deepEqual(error?.details?.left?.app, ['appDemoLog'])
	assert.deepEqual(reported, ['appDemoLog'])
})

test('default error logging redacts identities and handles unusual error messages', async (t) => {
	const logged = []
	t.mock.method(console, 'error', (...args) => logged.push(args))
	const userId = '11111111-2222-3333-4444-555555555555'
	/** @type {Array<[string, (id: string) => Promise<number>]>} */
	const families = [
		['appDemoLog', async (id) => { throw new Error(`key demos:forget:log:${id} timed out`) }],
		['privacyRound', async () => { throw Object.create(null) }],
		['auctionSeller', async () => 2]
	]
	const { forget } = parts({ failScopes: new Map([
		['acme', new Error(`scope failed for ${userId}`)],
		['globex', Object.assign(new Error(), { message: 503 })]
	]) })
	const error = await rejection(eraseIdentity(userId, { families, scopes: SCOPES, forget }))
	assert.equal(error?.code, 'FORGET_INCOMPLETE')
	assert.deepEqual(error.details.left.app, ['appDemoLog', 'privacyRound'])
	assert.deepEqual(error.details.erased.app, { auctionSeller: 2 })
	assert.equal(error.details.erased.scopes.length, 1)
	assert.equal(logged.length, 4)
	assert.equal(logged[0][1].family, 'appDemoLog')
	assert.equal(logged[0][1].message, 'key demos:forget:log:[redacted] timed out')
	assert.doesNotMatch(JSON.stringify(logged), new RegExp(userId))
	assert.equal(logged[1][1].family, 'privacyRound')
	assert.equal(logged[1][1].message, 'non-stringifiable error')
	assert.deepEqual(logged[2][1], { scope: 'acme', message: 'scope failed for [redacted]' })
	assert.deepEqual(logged[3][1], { scope: 'globex', message: '503' })
})

test('a throwing onError callback does not abort the erasure cascade', async () => {
	const { calls, families, forget } = parts({ failFamilies: new Set(['appDemoLog']) })
	const error = await rejection(eraseIdentity('u-1', {
		families,
		scopes: SCOPES,
		forget,
		onError: () => { throw new Error('logger broken') }
	}))
	assert.equal(error?.code, 'FORGET_INCOMPLETE')
	assert.deepEqual(error.details.left, { app: ['appDemoLog'], scopes: [] })
	assert.deepEqual(error.details.erased.app, { privacyRound: 1 })
	assert.equal(calls.filter(([name]) => name === 'forget').length, 3)
})

test('only a plain error code from a failed scope reaches the answer', async () => {
	/** @type {Map<string | null, Error>} */
	const failScopes = new Map([[null, Object.assign(new Error('secret detail'), { code: 'bad code <x>' })]])
	const { families, forget } = parts({ failScopes })
	const error = await rejection(eraseIdentity('u-1', { families, scopes: SCOPES, forget }))
	assert.deepEqual(error.details.left.scopes, [{ tenantId: null, code: 'FORGET_INCOMPLETE' }])
	assert.doesNotMatch(JSON.stringify(error.details), /secret detail/)
})

test('the details of the largest failed answer survive the error metadata limits', async () => {
	// Two scopes erased with every surface, one left, both families done: the
	// biggest details an answer carries. Oversized metadata is dropped whole.
	const { families, forget } = parts({ failScopes: new Map([['globex', storeDown()]]) })
	const error = await rejection(eraseIdentity('u-1', { families, scopes: SCOPES, forget }))
	assert.equal(error.details?.erased?.scopes?.length, 2)
	assert.equal(error.details?.left?.scopes?.length, 1)
})

test('mergeSurfaces sums per-tenant surfaces and keeps the largest aggregate count', () => {
	assert.deepEqual(
		mergeSurfaces([{ surfaces: { push: 1, aggregateCohorts: 2 } }, { surfaces: { push: 2, aggregateCohorts: 1 } }]),
		{ push: 3, aggregateCohorts: 2 }
	)
})
