import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { PAGINATION_LOG_LIMITS } from '../../src/lib/server/pagination-log.js'

// Evaluate the real module with its imports replaced. The log scripts run
// against real Redis in test/redis/pagination-log.test.js; here they record
// what the handlers ask of them.
async function paginationModule({ evicted = [], removed = [] } = {}) {
	const calls = { appended: [], trims: 0, published: [], direct: [] }
	const log = {
		append: async (raw) => { calls.appended.push(JSON.parse(raw)); return evicted },
		trimAppended: async () => { calls.trims++; return removed }
	}
	let seq = 400
	// Direct list commands only exist so that code bypassing the log still
	// runs and fails on its outcome rather than here.
	const record = (name, reply) => async (...args) => { calls.direct.push([name, ...args]); return reply }
	const redis = {
		redis: {
			set: async () => null,
			incr: async () => ++seq,
			rpush: record('rpush', 1),
			llen: record('llen', 450),
			lrange: record('lrange', []),
			ltrim: record('ltrim', 'OK')
		}
	}
	const deps = {
		live: Object.assign((handler) => handler, { stream: (_topic, loader) => loader }),
		TOPICS: { demoPaginationLog: 'pagination' },
		redis,
		createPaginationLog: () => log,
		PAGINATION_LOG_LIMITS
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
	const ctx = { publish: (...args) => calls.published.push(args) }
	return { module, calls, ctx }
}

test('an append past the cap announces the entry it displaced before the new one', async () => {
	const { module, calls, ctx } = await paginationModule({ evicted: [JSON.stringify({ id: 'log-201' })] })
	const entry = await module.appendLogEntry(ctx, { severity: 'warn', message: 'hello' })
	assert.deepEqual(calls.appended.map((written) => written.id), [entry.id])
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published.map(([topic, event, data]) => [topic, event, data.id]),
		[['pagination', 'deleted', 'log-201'], ['pagination', 'created', entry.id]])
})

test('purge removes the appended entries in one call and announces exactly those', async () => {
	const removed = ['log-201', 'log-202', 'log-203'].map((id) => JSON.stringify({ id }))
	const { module, calls, ctx } = await paginationModule({ removed })
	assert.deepEqual(await module.purge(ctx), { trimmed: 3 })
	assert.equal(calls.trims, 1)
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published.map(([, event, data]) => [event, data.id]),
		[['deleted', 'log-201'], ['deleted', 'log-202'], ['deleted', 'log-203']])
})
