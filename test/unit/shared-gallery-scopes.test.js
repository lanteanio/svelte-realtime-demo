import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { getPlatform, setCronPlatform } from 'svelte-realtime/server'
import { MAX_CHAOS_RUNS, deleteRun, onClose, setOnEmpty, states, trackSubscriber, untrackSubscriber } from '../../src/lib/server/chaos-state.js'
import { publishToEveryScope } from '../../src/lib/server/tenants.js'

async function evalModule(relativePath, deps) {
	let source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter((node) => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = `sharedGalleryTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	try {
		return await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${source}`).toString('base64'))
	} finally {
		delete globalThis[key]
	}
}

test('chaos ticker publishes each active user run to that user tenant wire topic', async () => {
	/** @type {(() => void) | null} */
	let tickFn = null
	const wire = []
	const ctxPubs = []
	const live = Object.assign((handler) => handler, {
		stream: (_topicFn, loader) => loader
	})
	const mod = await evalModule('../../src/live/demos/chaos.js', {
		live, MAX_CHAOS_RUNS, deleteRun, setOnEmpty, states, trackSubscriber, untrackSubscriber,
		TOPICS: { demoChaosTick: (uid) => `demos:chaos:tick:${uid}` },
		setInterval: (fn) => { tickFn = fn; return { unref() {} } },
		clearInterval: () => { tickFn = null }
	})
	const platform = { publish: (...args) => wire.push(args) }
	await mod.chaosTicks({ user: { id: 'u-acme' }, platform })

	await mod.startChaos({
		user: { id: 'u-acme' },
		tenantId: 'acme',
		platform,
		publish: (...args) => ctxPubs.push(['acme', ...args])
	}, { seed: 42, dropRate: 0.5 })
	await mod.startChaos({
		user: { id: 'u-pub' },
		tenantId: null,
		platform,
		publish: (...args) => ctxPubs.push([null, ...args])
	}, { seed: 7, dropRate: 0.2 })
	assert.equal(typeof tickFn, 'function')

	if (!tickFn) throw new Error('expected chaos ticker to arm')
	tickFn()
	assert.deepEqual(ctxPubs.map(([scope, topic, event]) => [scope, topic, event]), [
		['acme', 'demos:chaos:tick:u-acme', 'refreshed'],
		[null, 'demos:chaos:tick:u-pub', 'refreshed']
	])
	assert.deepEqual(wire.map(([topic, event, data]) => [topic, event, data.tickN]), [
		['@t/acme/demos:chaos:tick:u-acme', 'created', 1],
		['demos:chaos:tick:u-pub', 'created', 1]
	])
	onClose({ getUserData: () => ({ id: 'u-acme' }) })
	wire.length = 0
	tickFn()
	assert.deepEqual(wire.map(([topic, , data]) => [topic, data.tickN]), [['demos:chaos:tick:u-pub', 2]])
	await mod.stopChaos({ user: { id: 'u-pub' } })
})

test('privacy submissions from a tenant writer publish on the bare aggregate source topic', async () => {
	const barePublished = []
	const scopedPublished = []
	const live = Object.assign((handler) => handler, {
		aggregate: (_topic, reducers, options) => ({ reducers, options })
	})
	const mod = await evalModule('../../src/live/demos/privacy.js', {
		live,
		LiveError: class extends Error { constructor(code, message) { super(message); this.code = code } },
		publish: (...args) => barePublished.push(args),
		TOPICS: {
			demoPrivacyMoods: 'demos:privacy:moods',
			demoPrivacyAggRaw: 'demos:privacy:agg-raw',
			demoPrivacyAggPrivate: 'demos:privacy:agg-private'
		},
		ROUND_TTL_SECONDS: 180,
		roundOf: () => 12345,
		roundSetKey: (r) => `round:${r}`,
		redis: {
			redis: {
				scard: async () => 3,
				multi: () => {
					const pipe = {
						sadd: () => pipe,
						expire: () => pipe,
						scard: () => pipe,
						exec: async () => [[null, 1], [null, 1], [null, 3]]
					}
					return pipe
				}
			}
		}
	})

	const tenantCtx = {
		user: { id: 'u-acme' },
		tenantId: 'acme',
		publish: (...args) => scopedPublished.push(args)
	}
	await mod.submitMood(tenantCtx, 4)
	await mod.inviteCompanions(tenantCtx)
	const { roundId, distinct, k, resetInSeconds } = await mod.roundInfo()
	assert.deepEqual({ roundId, distinct, k }, { roundId: 12345, distinct: 3, k: 3 })
	assert.ok(resetInSeconds > 0 && resetInSeconds <= 60)
	assert.deepEqual(scopedPublished, [])
	assert.deepEqual(barePublished, [
		['demos:privacy:moods', 'submitted', { userId: 'u-acme', score: 4 }],
		['demos:privacy:moods', 'submitted', { userId: 'demo-companion-a:12345', score: 4 }],
		['demos:privacy:moods', 'submitted', { userId: 'demo-companion-b:12345', score: 2 }]
	])
})

test('pressure shed mutations and clear publish to public and both tenant scopes', async (t) => {
	const previousPlatform = getPlatform()
	t.after(() => setCronPlatform(/** @type {any} */ (previousPlatform)))
	const published = []
	setCronPlatform(/** @type {any} */ ({ publish: (...args) => published.push([null, ...args]) }))
	const rows = []
	const live = Object.assign((handler) => handler, { stream: (_topic, loader) => loader })
	const mod = await evalModule('../../src/live/demos/pressure.js', {
		live,
		LiveError: class extends Error {},
		TOPICS: { demoPressureTick: 'tick', demoPressureShed: 'shed', demoPressureNoise: 'noise' },
		leader: { isLeader: () => true, instanceId: 'worker-1' },
		loadPressureSnapshot: async () => null,
		pressureFirehose: { hooks: {} },
		publishToEveryScope,
		redis: {
			redis: {
				lrange: async () => [...rows],
				del: async () => { rows.length = 0; return 1 },
				multi: () => {
					const pipe = {
						lpush: (_k, raw) => { rows.unshift(raw); return pipe },
						lrange: () => pipe,
						ltrim: () => pipe,
						exec: async () => [[null, rows.length], [null, []], [null, 'OK']]
					}
					return pipe
				}
			}
		}
	})
	const ctx = {
		tenantId: 'acme',
		publish: (...args) => published.push(['acme', ...args]),
		tenant: (id) => ({ publish: (...args) => published.push([id, ...args]) })
	}
	await mod.simulateShed(ctx)
	await mod.clearShedLog(ctx)
	assert.deepEqual(published.map(([scope, topic, event]) => [scope, topic, event]), [
		[null, 'shed', 'created'],
		['acme', 'shed', 'created'],
		['globex', 'shed', 'created'],
		[null, 'shed', 'deleted'],
		['acme', 'shed', 'deleted'],
		['globex', 'shed', 'deleted']
	])
})
