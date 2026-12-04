import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { PAGINATION_LOG_LIMITS } from '../../src/lib/server/pagination-log.js'
import { DEMO_TENANTS, publishToEveryScope } from '../../src/lib/server/tenants.js'

// Exercise the real handlers with the datastore and metrics recorded here.
// Redis integration tests exercise the store independently on two connections.
async function paginationModule({ evicted = [], trimmed = [], trimmedCount = trimmed.length, refused = false } = {}) {
	const calls = { published: [], pages: [], dropped: [], refusals: 0, purges: [] }
	const log = {
		async initialize() {},
		async append(fields) {
			return { entry: refused ? null : { ...fields, seq: 401, id: 'log-401' }, removed: evicted, count: evicted.length }
		},
		async trimAppended() { throw new Error('scheduled purge must call purgeAppended(), not a 25-row trimAppended() batch') },
		async purgeAppended() { return { removed: trimmed, count: trimmedCount } },
		async page(offset, limit) { calls.pages.push([offset, limit]); return { data: [], hasMore: false, cursor: null } }
	}
	const deps = {
		live: Object.assign((handler) => handler, { stream: (_topic, loader) => loader }),
		LiveError: class extends Error {
			constructor(code, message) { super(message); this.code = code }
		},
		TOPICS: { demoPaginationLog: 'pagination' },
		paginationLog: () => log,
		recordDropped: count => calls.dropped.push(count),
		recordPurge: seconds => calls.purges.push(seconds),
		recordRefusal: () => { calls.refusals++ },
		PAGINATION_LOG_LIMITS,
		publishToEveryScope
	}
	let source = readFileSync(new URL('../../src/live/demos/pagination.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter((node) => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = `paginationTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	let module
	try {
		module = await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${source}`).toString('base64'))
	} finally { delete globalThis[key] }
	const tenantPublications = new Map(DEMO_TENANTS.map((tenantId) => [tenantId, []]))
	const recorder = (publications) => (topic, event, data) => publications.push([topic, event, data.id])
	const ctx = {
		publish: recorder(calls.published),
		tenant: (tenantId) => ({ publish: recorder(tenantPublications.get(tenantId)) })
	}
	return { module, calls, ctx, tenantPublications }
}

test('an append announces the displaced identity before the new entry', async () => {
	const { module, calls, ctx } = await paginationModule({ evicted: ['log-201'] })
	const entry = await module.appendLogEntry(ctx, { severity: 'warn', message: 'hello' })
	assert.equal(entry.message, 'hello')
	assert.equal(entry.severity, 'warn')
	assert.deepEqual(calls.published, [['pagination', 'deleted', 'log-201'], ['pagination', 'created', entry.id]])
	assert.deepEqual(calls.dropped, [1])
})

test('legacy recovery announces deletions on refusal and records one refused append', async () => {
	const { module, calls, ctx } = await paginationModule({ evicted: ['log-201'], refused: true })
	await assert.rejects(module.appendLogEntry(ctx, {}), { code: 'FULL' })
	assert.deepEqual(calls.published, [['pagination', 'deleted', 'log-201']])
	assert.deepEqual(calls.dropped, [1])
	assert.equal(calls.refusals, 1)
})

test('purge announces only the returned deletions while reporting the full removed count', async () => {
	const { module, calls, ctx, tenantPublications } = await paginationModule({ trimmed: ['log-201', 'log-202'], trimmedCount: 50 })
	assert.deepEqual(await module.purge(ctx), { trimmed: 50 })
	assert.deepEqual(calls.published, [['pagination', 'deleted', 'log-201'], ['pagination', 'deleted', 'log-202']])
	for (const tenantId of DEMO_TENANTS) assert.deepEqual(tenantPublications.get(tenantId), calls.published)
	assert.equal(calls.purges.length, 1)
	assert.ok(calls.purges[0] >= 0)
})

test('load-more preserves valid offsets and starts at zero for invalid cursors', async () => {
	const { module, calls } = await paginationModule()
	for (const offset of [25, undefined, -1, Number.MAX_SAFE_INTEGER + 1]) await module.logFeed({ cursor: { offset } })
	assert.deepEqual(calls.pages, [[25, 25], [0, 25], [0, 25], [0, 25]])
})
