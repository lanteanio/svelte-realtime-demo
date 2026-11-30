import assert from 'node:assert/strict'
import { test } from 'node:test'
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
	const beforeExecute = boardBeforeExecute({
		async consume(socket) {
			charged.push(socket)
			return { allowed: charged.length === 1, resetMs: 1000 }
		}
	}, localRevocation())
	const document = 'demos/collab-editor/editorDoc/__doc/'
	await beforeExecute(ws, document + 'sync')
	await assert.rejects(beforeExecute(ws, document + 'sync'), { code: 'RATE_LIMITED' })
	await beforeExecute(ws, document + 'update')
	await beforeExecute(ws, document + 'close')
	assert.deepEqual(charged, [ws, ws])
})
