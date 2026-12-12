import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { getPlatform, setCronPlatform } from 'svelte-realtime/server'
import {
	DEMO_TENANTS,
	isDemoTenant,
	createTenantScopeTracker,
	setTenantScopeTracker,
	publishPlatformToEveryScope,
	publishToEveryScope,
	publishFinalToEveryScope,
	publishTransientToEveryScope
} from '../../src/lib/server/tenants.js'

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

function fakeClusterRedis({ now = Date.now, onExec = null } = {}) {
	const hashes = new Map()
	const subscribers = new Set()
	const client = {
		key: (name) => `test:${name}`,
		redis: {
			pipeline() {
				const ops = []
				const pipe = {
					time() { ops.push(['time']); return pipe },
					publish(ch, msg) { ops.push(['publish', ch, msg]); return pipe },
					hset(key, field, value) { ops.push(['hset', key, field, value]); return pipe },
					hdel(key, field) { ops.push(['hdel', key, field]); return pipe },
					expire(key, sec) { ops.push(['expire', key, sec]); return pipe },
					hgetall(key) { ops.push(['hgetall', key]); return pipe },
					async exec() {
						const out = []
						for (const [op, a, b, c] of ops) {
							if (op === 'time') {
								const t = now()
								out.push([null, [String(Math.floor(t / 1000)), String((t % 1000) * 1000)]])
							} else if (op === 'publish') {
								for (const sub of subscribers) {
									if (sub.channels.has(a)) sub.emit('message', a, b)
								}
								out.push([null, subscribers.size])
							} else if (op === 'hset') {
								let map = hashes.get(a)
								if (!map) { map = new Map(); hashes.set(a, map) }
								map.set(b, c)
								out.push([null, 1])
							} else if (op === 'hdel') {
								const map = hashes.get(a)
								out.push([null, map?.delete(b) ? 1 : 0])
							} else if (op === 'expire') {
								out.push([null, 1])
							} else if (op === 'hgetall') {
								const map = hashes.get(a)
								out.push([null, map ? Object.fromEntries(map) : {}])
							}
						}
						if (onExec) await onExec(ops, out)
						return out
					}
				}
				return pipe
			}
		},
		duplicate() {
			const sub = Object.assign(new EventEmitter(), {
				channels: new Set(),
				async subscribe(ch) { this.channels.add(ch); subscribers.add(this) },
				disconnect() { subscribers.delete(this); this.channels.clear() }
			})
			return sub
		}
	}
	return { client, hashes, subscribers }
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
		setCronPlatform(/** @type {any} */ ({ authorizeWireSubscribe: mode => mode, publish: (...args) => { ctx.calls.push({ scope: null, args }) } }))
		const data = { id: 'evt-7' }
		const options = { seq: 7 }
		publishToEveryScope(ctx, 'demos:ticker', 'created', data, options)
		assert.deepEqual(ctx.calls, [null, 'acme', 'globex'].map((scope) => ({
			scope,
			args: ['demos:ticker', 'created', data, options]
		})))
	}
})

test('transient movement sends unsequenced frames on every active scope including the public writer', () => {
	const ctx = recordingCtx()
	const data = { note_id: 'note', x: 40, y: 50 }
	const options = { compress: false }
	publishTransientToEveryScope(ctx, 'board:moves', 'set', data, options)
	assert.deepEqual(ctx.calls, [], 'transient publishes bypass ctx.publish replay capture')
	assert.deepEqual(ctx.wireCalls, [
		['board:moves', 'set', data, { compress: false, seq: false }],
		['@t/acme/board:moves', 'set', data, { compress: false, seq: false }],
		['@t/globex/board:moves', 'set', data, { compress: false, seq: false }]
	])
	assert.equal(options.seq, undefined, 'caller options are not mutated')
})

test('transient movement from a tenant sends unsequenced frames on public and active tenants', () => {
	const ctx = recordingCtx('acme')
	const data = { note_id: 'note', x: 40, y: 50 }
	publishTransientToEveryScope(ctx, 'board:moves', 'set', data)
	assert.deepEqual(ctx.calls, [], 'tenant writer bypasses replay on transient frames too')
	assert.deepEqual(ctx.wireCalls, [
		['board:moves', 'set', data, { seq: false }],
		['@t/acme/board:moves', 'set', data, { seq: false }],
		['@t/globex/board:moves', 'set', data, { seq: false }]
	])
})

test('unsequenced frames skip empty tenant scopes across single and multi-replica trackers while sequenced events reach every scope, with grace for platform broadcasts and fail-open on disconnect', async (t) => {
	let clock = 10_000
	const now = () => clock
	const cluster = fakeClusterRedis()
	const replicaA = createTenantScopeTracker({ redis: cluster.client, instanceId: 'rep-a', graceMs: 30_000, heartbeatMs: 0, now })
	const replicaB = createTenantScopeTracker({ redis: cluster.client, instanceId: 'rep-b', graceMs: 30_000, heartbeatMs: 0, now })
	await replicaA.start()
	await replicaB.start()
	const prev = setTenantScopeTracker(replicaA)
	t.after(async () => {
		setTenantScopeTracker(prev)
		await replicaA.stop()
		await replicaB.stop()
	})

	// 0 tenant connections anywhere -> unsequenced frames stay public, while
	// each sequenced event still takes its place in every tenant's sequence.
	const ctxIdle = recordingCtx()
	publishToEveryScope(ctxIdle, 'board:notes', 'updated', { note_id: 'n1' })
	publishTransientToEveryScope(ctxIdle, 'board:moves', 'set', { note_id: 'n1', x: 1, y: 2 })
	publishFinalToEveryScope(ctxIdle, 'board:notes', 'updated', { note_id: 'n1' })
	assert.deepEqual(ctxIdle.calls.map(c => c.scope), [null, 'acme', 'globex', null, 'acme', 'globex'])
	assert.deepEqual(ctxIdle.wireCalls.map(c => c[0]), ['board:moves'])

	const platformCalls = []
	await publishPlatformToEveryScope({ publish: async (...args) => { platformCalls.push(args[0]) } }, 'demos:pressure:tick', 'set', {})
	assert.deepEqual(platformCalls, ['demos:pressure:tick'])

	// Globex connects on Replica B -> Replica A hears via pub/sub immediately
	const wsGlobex = { getUserData: () => ({ id: 'u-globex', tenant: 'globex' }) }
	replicaB.open(wsGlobex)
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(replicaA.isActive('acme', null, true), false)
	assert.equal(replicaA.isActive('globex', null, false), true)

	const ctxRemote = recordingCtx()
	publishTransientToEveryScope(ctxRemote, 'board:moves', 'set', { note_id: 'n1', x: 3, y: 4 })
	publishToEveryScope(ctxRemote, 'board:notes', 'updated', { note_id: 'n1' })
	assert.deepEqual(ctxRemote.wireCalls.map(c => c[0]), ['board:moves', '@t/globex/board:moves'])
	assert.deepEqual(ctxRemote.calls.map(c => c.scope), [null, 'acme', 'globex'])

	// Globex disconnects on Replica B -> transient skips immediately, platform broadcasts stay warm during grace
	replicaB.close(wsGlobex)
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(replicaA.isActive('globex', null, false), false, 'transient skips immediately at 0 live sockets')
	assert.equal(replicaA.isActive('globex', null, true), true, 'platform broadcasts honor the reconnect grace window')

	// After grace expires -> platform broadcasts skip too, sequenced events never do
	clock += 31_000
	assert.equal(replicaA.isActive('globex', null, true), false)
	const ctxExpired = recordingCtx()
	publishToEveryScope(ctxExpired, 'board:notes', 'updated', { note_id: 'n1' })
	publishFinalToEveryScope(ctxExpired, 'board:notes', 'updated', { note_id: 'n1' })
	assert.deepEqual(ctxExpired.calls.map(c => c.scope), [null, 'acme', 'globex', null, 'acme', 'globex'])

	// Redis subscriber drops -> tracker fails open so no tenant misses updates
	for (const sub of cluster.subscribers) sub.emit('close')
	assert.equal(replicaA.isActive('acme', null, false), true)
	assert.equal(replicaA.isActive('globex', null, true), true)
})

test('tenant scope sync survives concurrent local mutations, racing peer joins, clock skew, and graceful shutdown', async (t) => {
	let redisClock = 100_000
	let holdSync = null
	let releaseSync = () => {}
	const cluster = fakeClusterRedis({
		now: () => redisClock,
		onExec: async (ops) => {
			if (holdSync && ops.some(([op]) => op === 'hgetall')) {
				const gate = holdSync
				holdSync = null
				await gate
			}
		}
	})
	// Replica A and B have 60s of mutual wall-clock skew relative to Redis TIME.
	const replicaA = createTenantScopeTracker({
		redis: cluster.client, instanceId: 'rep-a', graceMs: 30_000, heartbeatMs: 0, now: () => redisClock + 60_000
	})
	const replicaB = createTenantScopeTracker({
		redis: cluster.client, instanceId: 'rep-b', graceMs: 30_000, heartbeatMs: 0, now: () => redisClock - 60_000
	})
	await replicaA.start()
	await replicaB.start()
	t.after(async () => {
		await replicaA.stop()
		await replicaB.stop()
	})

	// Put acme into local idle grace on Replica A, then pause syncAll mid-pipeline.
	const wsAcmeA = { getUserData: () => ({ id: 'a1', tenant: 'acme' }) }
	replicaA.open(wsAcmeA)
	replicaA.close(wsAcmeA)

	holdSync = new Promise((resolve) => { releaseSync = () => resolve(undefined) })
	const syncing = replicaA._syncForTest()

	// While Replica A's pipeline is in flight:
	// 1) local state mutates (a new acme socket opens on A), AND
	// 2) a remote globex socket opens on Replica B (pub/sub arrives before stale hgetall resolves).
	const wsAcmeA2 = { getUserData: () => ({ id: 'a2', tenant: 'acme' }) }
	const wsGlobexB = { getUserData: () => ({ id: 'b1', tenant: 'globex' }) }
	replicaA.open(wsAcmeA2)
	replicaB.open(wsGlobexB)
	await new Promise((resolve) => setImmediate(resolve))

	releaseSync()
	await syncing

	assert.equal(replicaA.isActive('acme', null, false), true, 'local acme socket stayed active')
	assert.equal(replicaA.isActive('globex', null, false), true, 'stale hgetall did not erase racing remote globex join despite clock skew')

	// Graceful shutdown on Replica B while globex is open preserves reconnect grace on Replica A.
	await replicaB.stop()
	assert.equal(replicaA.isActive('globex', null, false), false, 'transient skips once peer shuts down')
	assert.equal(replicaA.isActive('globex', null, true), true, 'replayed scopes preserve grace during rolling restart')

	// After grace expires, globex becomes inactive.
	redisClock += 31_000
	assert.equal(replicaA.isActive('globex', null, true), false)
})

test('finishing a public drag replays the latest value into both tenant scopes only when includeWriter is false', () => {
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
	setCronPlatform(/** @type {any} */ ({ authorizeWireSubscribe: mode => mode, publish: (...args) => { ctx.calls.push({ scope: null, args }) } }))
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
