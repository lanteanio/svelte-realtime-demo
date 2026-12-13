import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseAst } from 'vite'
import { LiveError } from 'svelte-realtime/server'
import { CircuitBrokenError, createCircuitBreaker, withBreaker } from 'svelte-adapter-uws-extensions/breaker'
import { REDIS_BREAKER_RESET_MS } from '../../src/lib/server/redis-breakers.js'
import { boardHooks, boardBeforeExecute, localRevocation } from '../helpers/board-observer.js'
import { attachSession } from '../../src/lib/server/session-revocation.js'

// The app's gates under the hooks realtime() returns, with recording plugins:
// what is refused, and which topic the presence and cursor plugins are given.
function setup(revocation = localRevocation()) {
	const joined = []
	const plugin = (name) => ({ hooks: { subscribe: (_ws, topic) => { joined.push(`${name} ${topic}`) } } })
	const hooks = boardHooks(plugin('presence'), plugin('cursor'), (user) => user?.tenant ?? null, revocation)
	const socket = (user) => ({ getUserData: () => user })
	return { hooks, joined, socket }
}

test('home stream subscribers receive no presence roster or cursor subscription', async () => {
	const { hooks, joined, socket } = setup()
	for (const tenant of [null, 'acme']) {
		const ws = socket({ id: 'visitor', tenant })
		const prefix = tenant ? '@t/' + tenant + '/' : ''
		for (const topic of ['boards', 'gallery:online', 'gallery:boards', 'gallery:recipients']) {
			assert.equal(await hooks.subscribe(ws, prefix + topic, {}), undefined)
		}
	}
	assert.deepEqual(joined, [])
})

test('board data streams keep the shared roster independent of their subscription lifecycle', async () => {
	const calls = []
	const plugin = { hooks: {
		subscribe: (_ws, topic) => calls.push(['subscribe', topic]),
		unsubscribe: (_ws, topic) => calls.push(['unsubscribe', topic])
	} }
	const hooks = boardHooks(plugin, plugin, user => user?.tenant ?? null)
	for (const tenant of [null, 'acme']) {
		const ws = { getUserData: () => ({ id: 'visitor', tenant }) }
		const board = (tenant ? '@t/acme/' : '') + 'board:12345678-1234-1234-1234-123456789abc'
		const topics = ['notes', 'settings', 'activity', 'moves'].map(name => board + ':' + name)
		for (const topic of topics) assert.equal(await hooks.subscribe(ws, topic, {}), undefined)
		assert.deepEqual({ ...await hooks.subscribeBatch(ws, topics, {}) }, {})
		for (const topic of topics) hooks.unsubscribe(ws, topic, {})
	}
	assert.deepEqual(calls, [])
})

test('a tenant connection keeps the org and private-room gates and joins plugins on its wire topic', async () => {
	const { hooks, joined, socket } = setup()
	const ws = socket({ id: 'u1', org: 'acme', tenant: 'acme' })

	assert.equal(await hooks.subscribe(ws, '@t/acme/audit:acme', {}), undefined)
	assert.deepEqual(joined.splice(0), ['presence @t/acme/audit:acme', 'cursor @t/acme/audit:acme'])

	for (const topic of ['@t/acme/audit:globex', '@t/acme/demos:chat:private', '@t/acme/demos:chat:private:presence', '@t/globex/audit:acme', '@t/globex/demos:chat:general', '@t/acme/@t/globex/audit:globex', '@t/acme/@t/acme/audit:acme']) {
		assert.equal(await hooks.subscribe(ws, topic, {}), 'FORBIDDEN', topic)
	}
	assert.deepEqual(joined, [], 'a refused topic joins no plugin')

	const denials = await hooks.subscribeBatch(ws, ['@t/acme/demos:chat:general', '@t/acme/audit:globex', '@t/acme/demos:fromseq:events'], {})
	assert.deepEqual({ ...denials }, { '@t/acme/audit:globex': 'FORBIDDEN' })
	assert.deepEqual(joined.splice(0), [
		'presence @t/acme/demos:chat:general', 'cursor @t/acme/demos:chat:general',
		'presence @t/acme/demos:fromseq:events', 'cursor @t/acme/demos:fromseq:events'
	])

	// The adapter calls the batch hook for server-side subscribes too, so
	// each refusal is checked there next to a topic it admits.
	const mixed = await hooks.subscribeBatch(ws, [
		'@t/acme/audit:acme', '@t/acme/@t/globex/audit:globex', '@t/acme/demos:chat:private',
		'@t/acme/demos:chat:private:presence', '@t/acme/audit:initech'
	], {})
	assert.deepEqual({ ...mixed }, {
		'@t/acme/@t/globex/audit:globex': 'FORBIDDEN',
		'@t/acme/demos:chat:private': 'FORBIDDEN',
		'@t/acme/demos:chat:private:presence': 'FORBIDDEN',
		'@t/acme/audit:initech': 'FORBIDDEN'
	})
	assert.deepEqual(joined.splice(0), ['presence @t/acme/audit:acme', 'cursor @t/acme/audit:acme'])
})

test('an untenanted connection is refused tenant topics and joins plugins on the plain topic', async () => {
	const { hooks, joined, socket } = setup()
	const ws = socket({ id: 'u2', org: 'globex', tenant: null })

	assert.equal(await hooks.subscribe(ws, '@t/acme/demos:chat:general', {}), 'FORBIDDEN')
	assert.equal(await hooks.subscribe(ws, 'audit:acme', {}), 'FORBIDDEN')
	assert.equal(await hooks.subscribe(ws, 'demos:chat:private', {}), 'FORBIDDEN')
	assert.deepEqual(joined, [])

	assert.equal(await hooks.subscribe(ws, 'audit:globex', {}), undefined)
	assert.deepEqual(joined.splice(0), ['presence audit:globex', 'cursor audit:globex'])
})

test('a socket whose identity was revoked is refused every subscribe and every call but the one it may answer', async () => {
	const revocation = localRevocation()
	const { hooks, joined } = setup(revocation)
	const userData = attachSession({ id: '11111111-1111-4111-8111-111111111111', org: 'acme', tenant: 'acme' }, 'AAAAAAAAAAAAAAAAAAAAAA')
	const ws = { getUserData: () => userData, end() {} }
	revocation.track(ws)
	const beforeExecute = boardBeforeExecute({ consume: async () => ({ allowed: true, resetMs: 0 }) }, revocation)

	assert.equal(await hooks.subscribe(ws, '@t/acme/demos:chat:general', {}), undefined)
	await beforeExecute(ws, 'demos/forget/auditTraces')
	joined.splice(0)

	await revocation.revoke(ws, { allow: ['demos/forget/forgetMe'] })

	assert.equal(await hooks.subscribe(ws, '@t/acme/demos:chat:general', {}), 'UNAUTHENTICATED')
	const denials = await hooks.subscribeBatch(ws, ['@t/acme/demos:chat:general', '@t/acme/audit:acme'], {})
	assert.deepEqual({ ...denials }, { '@t/acme/demos:chat:general': 'UNAUTHENTICATED', '@t/acme/audit:acme': 'UNAUTHENTICATED' })
	assert.deepEqual(joined, [], 'a revoked socket joins no plugin')
	await assert.rejects(beforeExecute(ws, 'demos/forget/auditTraces'), { code: 'UNAUTHENTICATED' })
	await assert.rejects(beforeExecute(ws, 'boards/cursors/moveCursor'), { code: 'UNAUTHENTICATED' }, 'per-frame calls are refused too')
	await beforeExecute(ws, 'demos/forget/forgetMe')
})

test('document snapshots spend the action budget while edits and cleanup do not', async () => {
	const ws = setup().socket({ id: 'editor' })
	const charged = []
	const networkCharged = []
	const beforeExecute = boardBeforeExecute({
		async consume(socket) {
			charged.push(socket)
			return { allowed: charged.length === 1, resetMs: 1000 }
		}
	}, localRevocation(), {
		async consume(socket) {
			networkCharged.push(socket)
			return { allowed: true, resetMs: 0 }
		}
	})
	const document = 'demos/collab-editor/editorDoc/__doc/'
	await beforeExecute(ws, document + 'sync')
	await assert.rejects(beforeExecute(ws, document + 'sync'), { code: 'RATE_LIMITED' })
	await beforeExecute(ws, document + 'update')
	await beforeExecute(ws, document + 'close')
	assert.deepEqual(charged, [ws, ws])
	assert.deepEqual(networkCharged, [ws])
})

test('new cookies share the network byte budget across both documents and encodings', async () => {
	const notices = []
	const costs = []
	const ws = id => ({ getUserData: () => ({ id }), send: data => notices.push(JSON.parse(data)) })
	const ordinary = { consume: () => assert.fail('updates do not spend the ordinary action budget') }
	const visitor = { consume: async (_ws, bytes) => ({ allowed: bytes !== 6, resetMs: 2000 }) }
	const address = { consume: async (ws, bytes) => {
		costs.push([ws.getUserData().id, bytes])
		if (costs.length === 3) throw new Error('Redis unavailable')
		return { allowed: costs.length === 1, resetMs: 4100 }
	} }
	const check = boardBeforeExecute(ordinary, localRevocation(), ordinary, visitor, address)
	const edit = 'demos/collab-editor/editorDoc/__doc/update'
	const board = 'demos/kanban/kanban/__doc/update'
	await check(ws('a'), board, ['version', [1, 2, 3], 8])
	await assert.rejects(check(ws('a'), board, ['version', new Uint8Array(6), 8]), { code: 'RATE_LIMITED' })
	await assert.rejects(check(ws('b'), edit, ['version', new Uint8Array(5), 9]), { code: 'RATE_LIMITED' })
	await assert.rejects(check(ws('c'), edit, ['version', [1], 10]), { code: 'SERVICE_UNAVAILABLE' })
	assert.deepEqual(costs, [['a', 3], ['b', 5], ['c', 1]])
	assert.deepEqual(notices.map(n => [n.data.mount, n.data.retryAfter]), [
		[8, 2000], [9, 4100], [10, REDIS_BREAKER_RESET_MS]
	])
})

test('both document editors spend bytes before execution and refuse unavailable storage', async () => {
	const notices = []
	const costs = []
	const ws = { getUserData: () => ({ id: 'editor' }), send: data => notices.push(JSON.parse(data)) }
	const ordinary = { consume: () => assert.fail('updates do not spend the ordinary action budget') }
	const check = boardBeforeExecute(ordinary, localRevocation(), ordinary, {
		async consume(socket, bytes) {
			assert.equal(socket, ws)
			costs.push(bytes)
			if (costs.length === 3) throw new Error('Redis unavailable')
			return { allowed: costs.length === 1, resetMs: 4000 }
		}
	})
	const edit = 'demos/collab-editor/editorDoc/__doc/update'
	await check(ws, edit, ['version', [1, 2, 3], 7])
	assert.deepEqual(notices, [])
	await assert.rejects(check(ws, 'demos/kanban/kanban/__doc/update', ['version', [1, 2], 8]), { code: 'RATE_LIMITED' })
	await assert.rejects(check(ws, edit, ['version', [1], 7]), { code: 'SERVICE_UNAVAILABLE' })
	assert.deepEqual(costs, [3, 2, 1])
	assert.deepEqual(notices.map(n => [n.topic, n.event, n.data.document, n.data.retryAfter]), [
		['demos:document-write', 'refused', 'kanban', 4000],
		['demos:document-write', 'refused', 'collab-editor', REDIS_BREAKER_RESET_MS]
	])
})

test('binary writes on both documents use the byte budget of the submitting mount', async () => {
	const notices = []
	const costs = []
	const ws = { getUserData: () => ({ id: 'editor' }), send: data => notices.push(JSON.parse(data)) }
	const ordinary = { consume: () => assert.fail('binary updates use the document budget') }
	const check = boardBeforeExecute(ordinary, localRevocation(), ordinary, {
		async consume(socket, bytes) {
			assert.equal(socket, ws)
			costs.push(bytes)
			return { allowed: costs.length === 1, resetMs: 2000 }
		}
	})
	await check(ws, 'demos/kanban/kanban/__doc/update', ['version', new Uint8Array(12).subarray(3, 8), 3])
	await assert.rejects(check(ws, 'demos/collab-editor/editorDoc/__doc/update', ['version', new Uint8Array(7), 4]), { code: 'RATE_LIMITED' })
	assert.deepEqual(costs, [5, 7])
	assert.deepEqual(notices.map(n => [n.topic, n.event, n.data.document, n.data.mount]), [
		['demos:document-write', 'refused', 'collab-editor', 4]
	])
})

test('a refusal identifies the submitting mount even after another sync', async () => {
	const notices = []
	const ws = { getUserData: () => ({ id: 'editor' }), send: data => notices.push(JSON.parse(data)) }
	const ordinary = { consume: async () => ({ allowed: true, resetMs: 0 }) }
	const check = boardBeforeExecute(ordinary, localRevocation(), ordinary, {
		async consume() { return { allowed: false, resetMs: 500 } }
	})
	const path = 'demos/kanban/kanban/__doc/'
	await check(ws, path + 'sync', ['version', null, 8])
	await check(ws, path + 'sync', ['version', null, 9])
	await assert.rejects(check(ws, path + 'update', ['version', [1], 8]), { code: 'RATE_LIMITED' })
	assert.deepEqual(notices.map(n => [n.event, n.data.mount]), [['mount', 8], ['mount', 9], ['refused', 8]])
})

test('a spent visitor or network budget tells the caller when it refills', async () => {
	const ready = { consume: async () => ({ allowed: true, resetMs: 0 }) }
	const spent = (/** @type {number} */ resetMs) => ({ consume: async () => ({ allowed: false, resetMs }) })
	const ws = { getUserData: () => ({ id: 'visitor' }) }
	const visitor = boardBeforeExecute(spent(4200), localRevocation(), ready)
	await assert.rejects(visitor(ws, 'visitor/myIdentity'), { code: 'RATE_LIMITED', retryAfter: 4200 })
	const network = boardBeforeExecute(ready, localRevocation(), spent(7300))
	await assert.rejects(network(ws, 'visitor/myIdentity'), { code: 'RATE_LIMITED', retryAfter: 7300 })
})

test('an open Redis admission circuit reports the cooldown to a gallery subscriber', async () => {
	const ready = { consume: async () => ({ allowed: true, resetMs: 0 }) }
	const unavailable = { consume: async () => { throw new CircuitBrokenError() } }
	const ws = { getUserData: () => ({ id: 'visitor' }) }
	for (const [personal, source] of [[unavailable, ready], [ready, unavailable]]) {
		const beforeExecute = boardBeforeExecute(personal, localRevocation(), source)
		await assert.rejects(beforeExecute(ws, 'gallery/onlineCount'), {
			code: 'SERVICE_UNAVAILABLE', retryAfter: REDIS_BREAKER_RESET_MS
		})
	}
})

test('a failed half-open Redis probe retains the cooldown until a later probe succeeds', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const circuit = createCircuitBreaker({ failureThreshold: 1, resetTimeout: REDIS_BREAKER_RESET_MS })
	const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
	let down = true
	const budget = { consume: () => withBreaker(circuit, async () => {
		if (down) throw reset
		return { allowed: true, resetMs: 0 }
	}) }
	const ready = { consume: async () => ({ allowed: true, resetMs: 0 }) }
	const admit = boardBeforeExecute(ready, localRevocation(), budget)
	const ws = { getUserData: () => ({ id: 'visitor' }) }
	const refused = { code: 'SERVICE_UNAVAILABLE', retryAfter: REDIS_BREAKER_RESET_MS }
	circuit.failure(reset)
	await assert.rejects(admit(ws, 'gallery/onlineCount'), refused)
	t.mock.timers.tick(REDIS_BREAKER_RESET_MS)
	await assert.rejects(admit(ws, 'gallery/onlineCount'), refused)
	down = false
	await assert.rejects(admit(ws, 'gallery/onlineCount'), refused)
	t.mock.timers.tick(REDIS_BREAKER_RESET_MS)
	await admit(ws, 'gallery/onlineCount')
})

test('only Redis transport and command availability failures are retryable at admission', async () => {
	const ready = { consume: async () => ({ allowed: true, resetMs: 0 }) }
	const ws = { getUserData: () => ({ id: 'visitor' }) }
	const errors = [
		[Object.assign(new Error(), { code: 'OPERATION_TIMEOUT', service: 'redis' }), true],
		[Object.assign(new Error(), { name: 'MaxRetriesPerRequestError' }), true],
		[Object.assign(new Error(), { code: 'ECONNREFUSED' }), true],
		[new Error('Command timed out'), true],
		[new Error('Connection is closed.'), true],
		[Object.assign(new Error('LOADING Redis is loading the dataset in memory'), { name: 'ReplyError' }), true],
		[Object.assign(new Error('TRYAGAIN'), { name: 'ReplyError' }), true],
		[Object.assign(new Error('CLUSTERDOWN'), { name: 'ReplyError' }), true],
		[Object.assign(new Error('MASTERDOWN'), { name: 'ReplyError' }), true],
		[new Error('Command timed out while parsing data'), false],
		[new LiveError('VALIDATION', 'Command timed out'), false],
		[Object.assign(new Error(), { code: 'OPERATION_TIMEOUT', service: 'postgres' }), false],
		[Object.assign(new Error(), { name: 'ReplyError', message: 'NOPERM' }), false],
		[Object.assign(new Error(), { name: 'ReplyError', message: 'WRONGTYPE' }), false],
		[new LiveError('VALIDATION', 'invalid request'), false]
	]
	for (const [error, retryable] of errors) {
		const admit = boardBeforeExecute({ consume: async () => { throw error } }, localRevocation(), ready)
		const attempt = admit(ws, 'gallery/onlineCount')
		if (retryable) await assert.rejects(attempt, { code: 'SERVICE_UNAVAILABLE', retryAfter: REDIS_BREAKER_RESET_MS })
		else await assert.rejects(attempt, actual => actual === error)
	}
})

function walkLiveFiles(dir) {
	const files = []
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name)
		if (entry.isDirectory()) files.push(...walkLiveFiles(full))
		else if (entry.isFile() && /\.(js|mjs|ts)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(full)
	}
	return files
}

function walkAst(node, visit) {
	if (!node || typeof node !== 'object') return
	if (Array.isArray(node)) {
		for (const item of node) walkAst(item, visit)
		return
	}
	visit(node)
	for (const key of Object.keys(node)) {
		if (key === 'type' || key === 'start' || key === 'end') continue
		walkAst(node[key], visit)
	}
}

function propertyName(node) {
	if (!node) return null
	if (node.type === 'Identifier') return node.name
	if (node.type === 'Literal' && typeof node.value === 'string') return node.value
	return null
}

function memberPropertyName(node) {
	if (!node.computed && node.property?.type === 'Identifier') return node.property.name
	if (node.computed && node.property?.type === 'Literal' && typeof node.property.value === 'string') return node.property.value
	return null
}

const FORBIDDEN_LIVE_PRIMITIVES = new Set(['derived', 'effect', 'aggregate', 'delta'])
const FORBIDDEN_STREAM_OPTIONS = new Set(['replay', 'delta', 'owner'])
const GATED_TOPIC_IDENTIFIERS = new Set(['demoAuditLog', 'demoChatRoom'])

function gatedModuleViolations(source) {
	const violations = []
	walkAst(parseAst(source), (node) => {
		if (node.type === 'MemberExpression' && node.object?.type === 'Identifier' && node.object.name === 'live') {
			const prop = memberPropertyName(node)
			if (prop && FORBIDDEN_LIVE_PRIMITIVES.has(prop)) violations.push(`live.${prop}`)
		}
		if (node.type === 'Property') {
			const key = !node.computed ? propertyName(node.key)
				: (node.key?.type === 'Literal' && typeof node.key.value === 'string' ? node.key.value : null)
			if (key && FORBIDDEN_STREAM_OPTIONS.has(key)) violations.push(`option:${key}`)
		}
	})
	return violations
}

function foreignTopicRefViolations(source) {
	const violations = []
	walkAst(parseAst(source), (node) => {
		if (node.type === 'Identifier' && GATED_TOPIC_IDENTIFIERS.has(node.name)) {
			violations.push(`identifier:${node.name}`)
		} else if (node.type === 'Literal' && typeof node.value === 'string' && /(?:^|\b)(?:audit:|demos:chat:)/.test(node.value)) {
			violations.push(`literal:${node.value}`)
		} else if (node.type === 'TemplateElement') {
			const text = node.value?.cooked ?? node.value?.raw ?? ''
			if (/(?:^|\b)(?:audit:|demos:chat:)/.test(text)) violations.push(`template:${text}`)
		}
	})
	return violations
}

test('gated audit and chat topics declare no derived, effect, aggregate, replay, or delta surfaces', () => {
	// Self-check that the AST checker catches tricky forms (regexes, nested templates, shorthand, bracket access, room owner).
	assert.deepEqual(gatedModuleViolations("const r = /[/*]/; const s = `${`/*`}`; export const x = live['derived'](); export const y = live.room({ replay, 'delta': true, owner: true })"), [
		'live.derived', 'option:replay', 'option:delta', 'option:owner'
	])
	assert.deepEqual(foreignTopicRefViolations("const a = TOPICS.demoAuditLog('acme'); const b = `demos:chat:${id}`"), [
		'identifier:demoAuditLog', 'template:demos:chat:'
	])

	const liveRoot = fileURLToPath(new URL('../../src/live', import.meta.url))
	const files = walkLiveFiles(liveRoot)
	const gatedModules = new Set(['demos/denials.js', 'demos/chat.js'])

	let checkedGated = 0
	for (const file of files) {
		const rel = relative(liveRoot, file).replace(/\\/g, '/')
		const source = readFileSync(file, 'utf8')
		if (gatedModules.has(rel)) {
			checkedGated++
			assert.deepEqual(gatedModuleViolations(source), [], `${rel} must not declare secondary reactive or replay surfaces over gated topics`)
		} else {
			assert.deepEqual(foreignTopicRefViolations(source), [], `${rel} must not reference gated audit or chat topics outside their owning modules`)
		}
	}
	assert.equal(checkedGated, gatedModules.size)
})
