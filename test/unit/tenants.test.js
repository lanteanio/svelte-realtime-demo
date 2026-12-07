import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getPlatform, setCronPlatform } from 'svelte-realtime/server'
import { DEMO_TENANTS, isDemoTenant, publishPlatformToEveryScope, publishToEveryScope, publishFinalToEveryScope, publishTransientToEveryScope } from '../../src/lib/server/tenants.js'

function recordingCtx(tenantId = null) {
	const calls = []
	const wireCalls = []
	return {
		calls,
		wireCalls,
		tenantId,
		publish: (...args) => { calls.push({ scope: tenantId, args }) },
		platform: { publish: (...args) => { wireCalls.push(args) } },
		tenant: (id) => ({ publish: (...args) => { calls.push({ scope: id, args }) } })
	}
}

test('a public event goes out unscoped and once into each tenant, with the same arguments', () => {
	const ctx = recordingCtx()
	const data = { id: 'evt-7', seq: 7 }
	const options = { seq: 7 }
	publishToEveryScope(ctx, 'demos:ticker', 'created', data, options)
	assert.deepEqual(ctx.calls.map((call) => call.scope), [null, 'acme', 'globex'])
	for (const call of ctx.calls) {
		assert.deepEqual(call.args, ['demos:ticker', 'created', data, options])
		assert.equal(call.args[3], options)
	}
})

test('an event without options keeps options undefined in every scope', () => {
	const ctx = recordingCtx()
	publishToEveryScope(ctx, 'demos:ticker', 'created', { id: 'evt-1' })
	assert.equal(ctx.calls.length, 1 + DEMO_TENANTS.length)
	for (const call of ctx.calls) assert.equal(call.args[3], undefined)
})

test('a tenant writer reaches the public scope and both tenants exactly once', (t) => {
	const previousPlatform = getPlatform()
	t.after(() => setCronPlatform(/** @type {any} */ (previousPlatform)))
	for (const tenantId of ['acme', 'globex']) {
		const ctx = recordingCtx(tenantId)
		setCronPlatform(/** @type {any} */ ({ publish: (...args) => { ctx.calls.push({ scope: null, args }) } }))
		const data = { id: 'evt-7' }
		const options = { seq: 7 }
		publishToEveryScope(ctx, 'demos:ticker', 'created', data, options)
		assert.deepEqual(ctx.calls, [null, 'acme', 'globex'].map((scope) => ({
			scope,
			args: ['demos:ticker', 'created', data, options]
		})))
	}
})

test('transient movement replays only the public writer and sends unsequenced tenant copies', () => {
	const ctx = recordingCtx()
	const data = { id: 'note', x: 40, y: 50 }
	const options = { compress: false }
	publishTransientToEveryScope(ctx, 'board:notes', 'updated', data, options)
	assert.deepEqual(ctx.calls, [{ scope: null, args: ['board:notes', 'updated', data, options] }])
	assert.deepEqual(ctx.wireCalls, ['acme', 'globex'].map(tenant => [
		`@t/${tenant}/board:notes`, 'updated', data, { compress: false, seq: false }
	]))
	assert.equal(options.seq, undefined, 'the writer options are not mutated')
})

test('transient movement from a tenant replays only that tenant and bypasses replay elsewhere', () => {
	const ctx = recordingCtx('acme')
	const data = { id: 'note', x: 40, y: 50 }
	publishTransientToEveryScope(ctx, 'board:notes', 'updated', data)
	assert.deepEqual(ctx.calls, [{ scope: 'acme', args: ['board:notes', 'updated', data, undefined] }])
	assert.deepEqual(ctx.wireCalls, [
		['board:notes', 'updated', data, { seq: false }],
		['@t/globex/board:notes', 'updated', data, { seq: false }]
	])
})

test('finishing a public drag replays the latest value into both tenant scopes only', () => {
	const ctx = recordingCtx()
	const data = { id: 'note', x: 400, y: 500 }
	publishFinalToEveryScope(ctx, 'board:notes', 'updated', data, false)
	assert.deepEqual(ctx.calls, ['acme', 'globex'].map(scope => ({
		scope, args: ['board:notes', 'updated', data, undefined]
	})))
	assert.deepEqual(ctx.wireCalls, [])
})

test('finishing a tenant drag replays public and the other tenant without duplicating the writer', (t) => {
	const previousPlatform = getPlatform()
	t.after(() => setCronPlatform(/** @type {any} */ (previousPlatform)))
	const ctx = recordingCtx('acme')
	const data = { id: 'note', x: 400, y: 500 }
	setCronPlatform(/** @type {any} */ ({ publish: (...args) => { ctx.calls.push({ scope: null, args }) } }))
	publishFinalToEveryScope(ctx, 'board:notes', 'updated', data, false)
	assert.deepEqual(ctx.calls, [null, 'globex'].map(scope => ({
		scope, args: ['board:notes', 'updated', data, undefined]
	})))
})

test('final publication isolates a scope failure and makes only one attempt per scope', () => {
	const ctx = recordingCtx()
	ctx.tenant = scope => ({ publish: (...args) => {
		if (scope === 'acme') throw new Error('publish failed')
		ctx.calls.push({ scope, args })
	} })
	const data = { id: 'note', x: 400, y: 500 }
	const failures = publishFinalToEveryScope(ctx, 'board:notes', 'updated', data)
	assert.deepEqual(ctx.calls.map(call => call.scope), [null, 'globex'])
	assert.deepEqual(failures.map(failure => failure.scope), ['acme'])
	assert.match(failures[0].error.message, /publish failed/)
})

test('platform-only broadcasts reach the public topic and both tenant topics', async () => {
	const sent = []
	const platform = {
		publish: async (...args) => {
			await Promise.resolve()
			sent.push(args)
		}
	}
	const data = { sampleStatus: 'fresh', ts: 42 }
	const options = { compress: false }
	await publishPlatformToEveryScope(platform, 'demos:pressure:tick', 'set', data, options)
	assert.deepEqual(sent, [
		['demos:pressure:tick', 'set', data, options],
		['@t/acme/demos:pressure:tick', 'set', data, options],
		['@t/globex/demos:pressure:tick', 'set', data, options]
	])
})

test('platform-only broadcasts still deliver remaining scopes when one scope rejects', async () => {
	const sent = []
	const platform = {
		publish: async (topic, ...rest) => {
			if (topic === '@t/acme/demos:pressure:tick') throw new Error('acme publish failed')
			sent.push([topic, ...rest])
		}
	}
	await assert.rejects(
		publishPlatformToEveryScope(platform, 'demos:pressure:tick', 'set', { ts: 1 }),
		/acme publish failed/
	)
	assert.deepEqual(sent, [
		['demos:pressure:tick', 'set', { ts: 1 }, undefined],
		['@t/globex/demos:pressure:tick', 'set', { ts: 1 }, undefined]
	])
})

test('the tenant list is fixed and only its members are tenants', () => {
	assert.deepEqual([...DEMO_TENANTS], ['acme', 'globex'])
	assert.equal(Object.isFrozen(DEMO_TENANTS), true)
	for (const value of ['acme', 'globex']) assert.equal(isDemoTenant(value), true)
	for (const value of [null, undefined, '', 'ACME', 'initech', 'acme ', ['acme'], 1]) assert.equal(isDemoTenant(value), false)
})
