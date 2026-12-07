import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseAst } from 'vite'
import { LiveError } from 'svelte-realtime/server'
import { isDemoOrg } from '../../src/lib/server/orgs.js'
import { topicDenial } from '../../src/lib/server/subscribe-hooks.js'
import { publishToEveryScope } from '../../src/lib/server/tenants.js'
import { TOPICS } from '../../src/lib/server/topics.js'

test('the audit loader and append check the organization before reading, writing or publishing', async () => {
	const source = readFileSync(new URL('../../src/live/demos/denials.js', import.meta.url), 'utf8')
	const nodes = /** @type {any} */ (parseAst(source)).body
	const declaration = (name) => nodes.find(node => node.declaration?.declarations?.[0]?.id?.name === name).declaration.declarations[0]
	const guard = nodes.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'requireAuditAccess')
	const guardSource = source.slice(guard.start, guard.end)
	const handler = (name, index) => {
		const fn = declaration(name).init.arguments[index]
		return source.slice(fn.start, fn.end)
	}
	const writes = []
	const reads = []
	const [append, load] = new Function('LiveError', 'TOPICS', 'topicDenial', 'isDemoOrg', 'publishToEveryScope', 'pushEntry', 'getLog',
		guardSource + '; return [' + handler('appendEntry', 0) + ',' + handler('auditLog', 1) + ']')(
			LiveError, TOPICS, topicDenial, isDemoOrg, publishToEveryScope, (org, entry) => writes.push(['write', org, entry]), org => reads.push(org))
	const ctx = {
		user: { org: 'acme', name: 'visitor' },
		publish: (topic, event, entry) => writes.push([null, event, topic, entry]),
		tenant: (id) => ({ publish: (topic, event, entry) => writes.push([id, event, topic, entry]) })
	}
	for (const org of ['globex', 'unknown', ['acme'], ['globex']]) {
		await assert.rejects(append(ctx, org, 'test entry'), { code: 'FORBIDDEN' })
		await assert.rejects(load(ctx, org), { code: 'FORBIDDEN' })
		assert.deepEqual(writes, [])
		assert.deepEqual(reads, [])
	}
	await load(ctx, 'acme')
	assert.deepEqual(reads, ['acme'])
	const entry = await append(ctx, 'acme', 'test entry')
	assert.deepEqual(writes, [
		['write', 'acme', entry],
		[null, 'created', TOPICS.demoAuditLog('acme'), entry],
		['acme', 'created', TOPICS.demoAuditLog('acme'), entry],
		['globex', 'created', TOPICS.demoAuditLog('acme'), entry]
	])
})
