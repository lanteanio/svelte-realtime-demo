import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseAst } from 'vite'
import { LiveError } from 'svelte-realtime/server'

// forgetMe as declared in src/live/demos/forget.js, with recording stand-ins
// for Redis, live.forget and the revocation it must run first.
function forgetMeWith({ revoke }) {
	const source = readFileSync(new URL('../../src/live/demos/forget.js', import.meta.url), 'utf8')
	const nodes = (/** @type {any} */ (parseAst(source))).body
	const declared = (name) => nodes.map((node) => node.type === 'ExportNamedDeclaration' ? node.declaration : node)
		.find((node) => node?.type === 'VariableDeclaration' && node.declarations.some((d) => d.id?.name === name))
	const bodies = ['FORGET_RPC', 'logKey', 'forgetMe'].map((name) => {
		const declaration = declared(name)
		assert.ok(declaration, `forget.js declares ${name}`)
		return source.slice(declaration.start, declaration.end)
	}).join('\n')
	const calls = []
	const live = Object.assign((fn) => fn, {
		forget: async (userId, options) => {
			calls.push(['live.forget', userId, options.tenantId])
			return { ok: true, at: 1, rowsAffected: 2, surfaces: { push: 2 } }
		}
	})
	const redis = { redis: {
		llen: async (key) => { calls.push(['llen', key]); return 3 },
		del: async (key) => { calls.push(['del', key]); return 1 }
	} }
	const sessionRevocation = {
		revoke: async (ws, options) => { calls.push(['revoke', options.allow]); return revoke() },
		settle: (ws, options) => { calls.push(['settle', options]) }
	}
	const forgetMe = new Function('live', 'LiveError', 'redis', 'sessionRevocation', `${bodies}; return forgetMe`)(live, LiveError, redis, sessionRevocation)
	const ctx = { ws: {}, user: { id: '11111111-1111-4111-8111-111111111111' }, tenantId: 'acme' }
	return { run: () => forgetMe(ctx), calls }
}

test('forgetMe erases nothing when access cannot be revoked, and keeps the socket for a retry', async () => {
	const { run, calls } = forgetMeWith({ revoke: async () => { throw new Error('the connection does not name its session') } })
	await assert.rejects(run(), (error) => error instanceof LiveError && error.code === 'FORGET_INCOMPLETE')
	assert.deepEqual(calls, [
		['revoke', ['demos/forget/forgetMe']],
		['settle', { close: false }]
	])
})

test('forgetMe revokes access first, then erases both halves, then lets the socket close', async () => {
	const { run, calls } = forgetMeWith({ revoke: async () => {} })
	const result = await run()
	assert.deepEqual(calls.map(([name]) => name), ['revoke', 'llen', 'del', 'live.forget', 'settle'])
	assert.deepEqual(calls.at(-1), ['settle', { close: true }])
	assert.deepEqual(calls[3], ['live.forget', '11111111-1111-4111-8111-111111111111', 'acme'])
	assert.deepEqual(result, { ok: true, at: 1, rowsAffected: 5, surfaces: { appDemoLog: 3, push: 2 } })
})
