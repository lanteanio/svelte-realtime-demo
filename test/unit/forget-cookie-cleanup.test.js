import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseAst } from 'vite'

const source = readFileSync(new URL('../../src/routes/demos/forget/session/+server.js', import.meta.url), 'utf8')
const declaration = parseAst(source).body
	.flatMap(node => node.type === 'ExportNamedDeclaration' && node.declaration?.type === 'FunctionDeclaration' ? [node.declaration] : [])
	.find(node => node.id?.name === 'DELETE')
if (!declaration) throw new Error('Missing DELETE session cleanup handler')
// Vite exposes the source range on its ESTree nodes.
const { start, end } = /** @type {typeof declaration & { start: number, end: number }} */ (declaration)
const load = new Function('error', 'sessionExists', 'dev', 'return (' + source.slice(start, end) + ')')
const url = new URL('https://demo.test/demos/forget/session')

test('cookie cleanup requires a confirmed dead session and matching origin', async () => {
	const deleted = []
	const cookies = { get: () => 'test-cookie', delete: (...args) => deleted.push(args) }
	const error = (status, message) => { throw Object.assign(new Error(message), { status }) }
	let reads = 0
	const live = load(error, async () => { reads++; return true }, false)
	const request = new Request(url, { method: 'DELETE', headers: { origin: url.origin } })
	const other = new Request(url, { method: 'DELETE', headers: { origin: 'https://other.test' } })
	await assert.rejects(live({ request: other, url, cookies }), { status: 403 })
	assert.equal(reads, 0)
	await assert.rejects(live({ request, url, cookies }), { status: 409 })
	const outage = load(error, async () => { throw new Error('test store unavailable') }, false)
	await assert.rejects(outage({ request, url, cookies }), { status: 503 })
	assert.deepEqual(deleted, [])
	const gone = load(error, async () => false, false)
	assert.equal((await gone({ request, url, cookies })).status, 204)
	assert.deepEqual(deleted, [['identity', { path: '/', httpOnly: true, secure: true, sameSite: 'lax' }]])
})
