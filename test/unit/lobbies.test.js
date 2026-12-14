import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { shortCodes } from 'svelte-realtime/server'

async function lobbiesModule() {
	class LiveError extends Error {
		constructor(code, message) {
			super(message)
			this.code = code
		}
	}
	const live = Object.assign((handler) => handler, {
		room: (config) => config
	})
	const deps = {
		live,
		shortCodes,
		LiveError,
		env: { ROOMS_CODE_SECRET: 'demo-lobbies-code-secret' },
		TOPICS: { demoLobbiesRoom: (id) => `demos:lobbies:${id}` }
	}
	let sourceCode = readFileSync(new URL('../../src/live/demos/lobbies.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(sourceCode))).body.filter((node) => node.type === 'ImportDeclaration').reverse()) {
		sourceCode = sourceCode.slice(0, item.start) + sourceCode.slice(item.end)
	}
	const key = `lobbiesTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	try {
		return await import(
			'data:text/javascript;base64,' +
			Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${sourceCode}`).toString('base64')
		)
	} finally {
		delete globalThis[key]
	}
}

test('lobby guard validates numeric table ids and rejects malformed or unsafe values', async () => {
	const mod = await lobbiesModule()
	assert.equal(typeof mod.lobby.guard, 'function')
	const ctx = { user: { id: 'u1', name: 'Visitor', color: '#888888' } }

	for (const valid of ['0', '1', '42', '999999999', '1234567890', String(62 ** 6 - 1)]) {
		assert.doesNotThrow(() => mod.lobby.guard(ctx, valid), `valid id ${valid}`)
	}

	const invalid = [
		'',
		' ',
		'01',
		'-1',
		'1.5',
		'abc',
		'bad"id',
		'bad\\id',
		'bad\nid',
		'bad\rid',
		'bad\x00id',
		'bad\uD800id',
		'1"2\\3\r\n\x07',
		String(62 ** 6),
		'999999999999',
		null,
		undefined,
		42,
		['1']
	]
	for (const bad of invalid) {
		assert.throws(() => mod.lobby.guard(ctx, bad), { code: 'VALIDATION' }, `invalid id ${JSON.stringify(bad)}`)
	}
})

test('lobby topic function stays plain so replay pattern inference succeeds on probe arguments', async () => {
	const mod = await lobbiesModule()
	const probe = new Proxy({}, {
		get(_target, prop) {
			if (prop === Symbol.toPrimitive) return () => '__probe__'
			return undefined
		}
	})
	assert.equal(mod.lobby.topic({}, probe), 'demos:lobbies:__probe__')
})
