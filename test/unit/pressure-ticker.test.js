import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseAst } from 'vite'
import { publishPlatformToEveryScope, publishToEveryScope } from '../../src/lib/server/tenants.js'

async function pressureTicker() {
	let callback
	let saved
	let sampleFault = ''
	let clock = 0
	let isLeader = true
	const warnings = []
	const events = []
	const deliveries = []
	const platform = {
		get pressure() {
			if (sampleFault === 'adapter') throw new Error('injected adapter sample failure')
			return { publishRate: 37, memoryMB: 91, reason: 'NONE' }
		},
		publish: (topic, _event, payload) => {
			deliveries.push([topic, payload])
			if (topic === 'pressure') events.push(payload)
		}
	}
	const deps = {
		live: Object.assign((handler) => handler, { stream: (_topic, loader) => loader }),
		TOPICS: { demoPressureTick: 'pressure' },
		publishPlatformToEveryScope,
		publishToEveryScope,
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
		events, deliveries, warnings,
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
	assert.deepEqual(
		h.deliveries.slice(-3).map(([topic, payload]) => [topic, payload.sampleStatus]),
		[
			['pressure', 'fresh'],
			['@t/acme/pressure', 'fresh'],
			['@t/globex/pressure', 'fresh']
		]
	)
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

const LINUX_LOW_FD_CHILD = `
import assert from 'node:assert/strict'
import { openSync, closeSync, readFileSync } from 'node:fs'
import { parseAst } from 'vite'

const [sourcePath, mode] = process.argv.slice(1)
let callback
let saved
let clock = 0
let isLeader = mode !== 'follower-emfile'
const warnings = []
const events = []
const osErrors = []
const nativeMemoryUsage = process.memoryUsage.bind(process)
const platform = {
	get pressure() { return { publishRate: 37, memoryMB: 91, reason: 'NONE' } },
	publish: (topic, _event, payload) => { if (topic === 'pressure') events.push(payload) }
}
const deps = {
	live: Object.assign((handler) => handler, { stream: (_topic, loader) => loader }),
	LiveError: class LiveError extends Error {},
	TOPICS: { demoPressureTick: 'pressure', demoPressureShed: 'shed', demoPressureNoise: 'noise' },
	publishPlatformToEveryScope: async (target, topic, event, data, options) => {
		await target.publish(topic, event, data, options)
		await target.publish('@t/acme/' + topic, event, data, options)
		await target.publish('@t/globex/' + topic, event, data, options)
	},
	publishToEveryScope: (ctx, topic, event, data, options) => ctx.publish(topic, event, data, options),
	leader: { isLeader: () => isLeader, instanceId: 'replica-' + mode },
	redis: { redis: { set: async (_k, v) => { saved = v }, get: async () => saved } },
	process: {
		env: process.env,
		memoryUsage: () => {
			try { return nativeMemoryUsage() }
			catch (err) {
				osErrors.push({ code: err?.code, message: err?.message })
				throw err
			}
		}
	},
	Date: { now: () => 1_700_000_000_000 + clock },
	performance: { now: () => clock },
	console: { warn: (message) => { warnings.push(message) } },
	setInterval: (fn) => { callback = fn; return 1 },
	clearInterval: () => {}
}
let source = readFileSync(sourcePath, 'utf8')
for (const item of parseAst(source).body.filter((node) => node.type === 'ImportDeclaration').reverse()) {
	source = source.slice(0, item.start) + source.slice(item.end)
}
const key = 'pressureLowFd_' + crypto.randomUUID()
globalThis[key] = deps
let mod
try {
	const bound = 'const {' + Object.keys(deps).join(',') + '} = globalThis[' + JSON.stringify(key) + ']\\n'
	mod = await import('data:text/javascript;base64,' + Buffer.from(bound + source).toString('base64'))
} finally { delete globalThis[key] }
mod.armPressureTicker(platform)

async function tick(elapsed = 500) {
	clock += elapsed
	await callback()
	return events.at(-1)
}

function exhaustDescriptors() {
	const fds = []
	let err = null
	while (true) {
		try { fds.push(openSync('/dev/null', 'r')) }
		catch (e) { err = e; break }
	}
	assert.equal(err?.code, 'EMFILE', 'expected OS EMFILE when exhausting descriptor table')
	return fds
}

function releaseDescriptors(fds) {
	for (const fd of fds) closeSync(fd)
	fds.length = 0
}

if (mode === 'leader-stale-recover') {
	const healthy = await tick()
	assert.equal(healthy.sampleStatus, 'fresh')
	assert.ok(healthy.heapUsedMB > 0)
	const fds = exhaustDescriptors()
	const stale = []
	try {
		stale.push(await tick(), await tick(), await tick())
	} finally { releaseDescriptors(fds) }
	const recovered = await tick()
	assert.equal(osErrors.length, 3)
	for (const e of osErrors) {
		assert.equal(e.code, 'EMFILE')
		assert.match(e.message, /EMFILE.*uv_resident_set_memory/)
	}
	for (const item of stale) {
		assert.equal(item.sampleStatus, 'stale')
		assert.equal(item.ts, healthy.ts)
	}
	assert.equal(warnings.length, 1)
	assert.equal(events.length, 5)
	assert.equal(recovered.sampleStatus, 'fresh')
	assert.ok(recovered.ts > healthy.ts && recovered.heapUsedMB > 0)
	assert.deepEqual(await mod.pressureSnapshot(), recovered)
} else if (mode === 'leader-unavailable-recover') {
	const fds = exhaustDescriptors()
	let first
	let second
	try {
		first = await tick()
		second = await tick()
	} finally { releaseDescriptors(fds) }
	const recovered = await tick()
	assert.equal(osErrors.length, 2)
	for (const e of osErrors) {
		assert.equal(e.code, 'EMFILE')
		assert.match(e.message, /EMFILE.*uv_resident_set_memory/)
	}
	assert.deepEqual(first, { sampleStatus: 'unavailable', ts: null, instanceId: 'replica-' + mode })
	assert.deepEqual(second, { sampleStatus: 'unavailable', ts: null, instanceId: 'replica-' + mode })
	assert.equal(warnings.length, 1)
	assert.equal(events.length, 3)
	assert.equal(recovered.sampleStatus, 'fresh')
	assert.ok(recovered.ts > 0 && recovered.heapUsedMB > 0)
} else if (mode === 'follower-emfile') {
	const fds = exhaustDescriptors()
	try {
		await tick()
		await tick()
		await tick()
	} finally { releaseDescriptors(fds) }
	assert.equal(osErrors.length, 0)
	assert.equal(events.length, 0)
	assert.equal(warnings.length, 0)
} else if (mode === 'benign-control') {
	const a = await tick()
	const b = await tick()
	const c = await tick()
	assert.equal(osErrors.length, 0)
	assert.equal(warnings.length, 0)
	assert.equal(a.sampleStatus, 'fresh')
	assert.equal(b.sampleStatus, 'fresh')
	assert.equal(c.sampleStatus, 'fresh')
	assert.ok(a.ts < b.ts && b.ts < c.ts)
} else {
	throw new Error('unknown mode: ' + mode)
}
`

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

function runUnderLowFdLimit(sourcePath, mode) {
	return new Promise((resolve) => {
		const child = spawn(
			'sh',
			['-c', 'ulimit -n 128 && exec "$0" --input-type=module -e "$1" "$2" "$3"', process.execPath, LINUX_LOW_FD_CHILD, sourcePath, mode],
			{ cwd: REPO_ROOT, stdio: ['ignore', 'ignore', 'pipe'] }
		)
		let stderr = ''
		child.stderr.on('data', (chunk) => { stderr += chunk })
		child.on('error', (err) => resolve({ mode, code: -1, signal: null, stderr: err.message }))
		child.on('close', (code, signal) => resolve({ mode, code, signal, stderr: stderr.trim() }))
	})
}

test(
	'Linux descriptor exhaustion triggers OS EMFILE on memoryUsage without crashing the ticker and recovers alongside a healthy control',
	{ skip: process.platform !== 'linux' },
	async () => {
		const sourcePath = fileURLToPath(new URL('../../src/live/demos/pressure.js', import.meta.url))
		const outcomes = await Promise.all([
			runUnderLowFdLimit(sourcePath, 'leader-stale-recover'),
			runUnderLowFdLimit(sourcePath, 'leader-unavailable-recover'),
			runUnderLowFdLimit(sourcePath, 'follower-emfile'),
			runUnderLowFdLimit(sourcePath, 'benign-control')
		])
		for (const outcome of outcomes) {
			assert.equal(outcome.code, 0, `${outcome.mode} failed (exit ${outcome.code}, signal ${outcome.signal}): ${outcome.stderr}`)
		}
	}
)
