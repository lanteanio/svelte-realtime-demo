import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'

async function pressureTicker() {
	let callback
	let saved
	let sampleFault = ''
	let clock = 0
	let isLeader = true
	const warnings = []
	const events = []
	const platform = {
		get pressure() {
			if (sampleFault === 'adapter') throw new Error('injected adapter sample failure')
			return { publishRate: 37, memoryMB: 91, reason: 'NONE' }
		},
		publish: (_topic, _event, payload) => { events.push(payload) }
	}
	const deps = {
		live: Object.assign((handler) => handler, { stream: (_topic, loader) => loader }),
		TOPICS: { demoPressureTick: 'pressure' },
		leader: { isLeader: () => isLeader, instanceId: 'replica' },
		redis: { redis: {
			set: async (_key, value, mode, seconds) => {
				assert.equal(mode, 'EX')
				assert.equal(seconds, 30)
				saved = value
			},
			get: async () => saved
		} },
		process: { env: process.env, memoryUsage: () => {
			if (sampleFault === 'heap') throw new Error('injected memory sampling failure')
			return process.memoryUsage()
		} },
		Date: { now: () => 1_000_000 + clock },
		performance: { now: () => clock },
		console: { warn: (message) => { warnings.push(message) } },
		setInterval: (fn) => { callback = fn; return 1 },
		clearInterval: () => {}
	}
	let source = readFileSync(new URL('../../src/live/demos/pressure.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter((node) => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = 'pressureTicker' + crypto.randomUUID()
	globalThis[key] = deps
	let module
	try {
		const bound = 'const {' + Object.keys(deps).join(',') + '} = globalThis[' + JSON.stringify(key) + ']\n'
		module = await import('data:text/javascript;base64,' + Buffer.from(bound + source).toString('base64'))
	} finally { delete globalThis[key] }
	module.armPressureTicker(platform)
	return {
		events, warnings,
		setLeader(value) { isLeader = value },
		async tick(fault = '', elapsed = 500) {
			sampleFault = fault
			clock += elapsed
			await callback()
			return events.at(-1)
		},
		load: module.pressureSnapshot
	}
}

test('failed pressure samples stay unavailable or retain the last real measurement until recovery', async () => {
	const h = await pressureTicker()
	const first = await h.tick('heap')
	assert.deepEqual(first, { sampleStatus: 'unavailable', ts: null, instanceId: 'replica' })
	assert.deepEqual(await h.load(), first)
	const healthy = await h.tick()
	assert.equal(healthy.sampleStatus, 'fresh')
	assert.equal(healthy.publishRate, 37)
	assert.ok(healthy.heapUsedMB > 0 && healthy.heapTotalMB >= healthy.heapUsedMB)
	for (const fault of ['adapter', 'heap', 'adapter']) {
		const stale = await h.tick(fault)
		assert.deepEqual(stale, { ...healthy, sampleStatus: 'stale' })
		assert.deepEqual(await h.load(), stale)
	}
	const recovered = await h.tick()
	assert.equal(recovered.sampleStatus, 'fresh')
	assert.ok(recovered.ts > healthy.ts)
	assert.deepEqual(await h.load(), recovered)
	assert.equal(h.warnings.length, 1)
	assert.match(h.warnings[0], /sample pressure/)
})

test('repeated or flapping failures emit at most one diagnostic per minute', async () => {
	const h = await pressureTicker()
	await h.tick('adapter')
	for (let i = 0; i < 50; i++) {
		await h.tick()
		await h.tick('heap')
	}
	assert.equal(h.warnings.length, 1)
	await h.tick('heap', 10_000)
	assert.equal(h.warnings.length, 2)
	assert.equal(h.warnings[0], h.warnings[1])
})

test('a follower does not publish and a new leadership term starts without old measurements', async () => {
	const h = await pressureTicker()
	await h.tick()
	h.setLeader(false)
	await h.tick('adapter')
	assert.equal(h.events.length, 1)
	assert.equal(h.warnings.length, 0)
	h.setLeader(true)
	assert.equal((await h.tick('adapter')).sampleStatus, 'unavailable')
})
