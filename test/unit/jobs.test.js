import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'

/** Evaluate the real src/live/demos/jobs.js with its imports replaced. */
async function load({ tasks = null, pgClient = null, jobs = { status: 'disabled', table: null } } = {}) {
	const calls = { published: [], queries: [] }
	class LiveError extends Error { constructor(code, message) { super(message); this.code = code } }
	const live = Object.assign(handler => handler, {
		stream: (_topic, handler) => handler,
		cron: (_schedule, _topic, handler) => handler
	})
	const deps = {
		live, LiveError,
		TOPICS: { demoJobsList: 'jobs:list', demoJobsStats: 'jobs:stats' },
		tasks,
		pgClient: pgClient && { query: async (...args) => { calls.queries.push(args); return { rowCount: 0 } } },
		TASKS_TABLE: 'demos_jobs_tasks',
		jobsStatus: () => jobs
	}
	let source = readFileSync(new URL('../../src/live/demos/jobs.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter(node => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = `jobsTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	let module
	try {
		module = await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${source}`).toString('base64'))
	} finally { delete globalThis[key] }
	return { module, calls, ctx: { publish: (...args) => calls.published.push(args) } }
}

test('with a job table difference the demo names the table and every RPC answers UNAVAILABLE with it', async () => {
	const { module, calls, ctx } = await load({ pgClient: true, jobs: { status: 'schema-mismatch', table: 'demos_jobs_tasks' } })
	const state = await module.myJobsState(ctx)
	assert.equal(state.available, false)
	assert.equal(state.unavailable.reason, 'schema')
	assert.match(state.unavailable.message, /the demos_jobs_tasks table does not match/)
	for (const call of [() => module.enqueueJob(ctx, { mode: 'succeed' }), () => module.forceTakeover(ctx, 'task-1'), () => module.clearJobs(ctx)]) {
		await assert.rejects(call(), { code: 'UNAVAILABLE', message: state.unavailable.message })
	}
	assert.deepEqual([calls.queries.length, calls.published.length], [0, 0])
})

test('without PostgreSQL the demo keeps its Postgres-required answer', async () => {
	const { module, ctx } = await load()
	const state = await module.myJobsState(ctx)
	assert.deepEqual([state.available, state.unavailable.reason], [false, 'postgres'])
	await assert.rejects(module.enqueueJob(ctx, {}), { code: 'UNAVAILABLE', message: 'Postgres required for /demos/jobs' })
})

const storedError = () => ({
	name: 'Error',
	message: 'intentional always-fail',
	code: 'E_DEMO',
	stack: 'Error: intentional always-fail\n    at simulateWork (file:///app/build/server/chunks/jobs.js:80:13)',
	cause: { message: 'connect to redis://cache.internal:6379 failed' },
	truncated: true,
	handlerDetail: 'attached by the handler'
})

test('the public error keeps exactly name, message and a string code', async () => {
	const { module } = await load()
	const projected = module.publicError(storedError())
	assert.deepEqual(projected, { name: 'Error', message: 'intentional always-fail', code: 'E_DEMO' })
	assert.deepEqual(Object.keys(projected).sort(), ['code', 'message', 'name'])
	assert.deepEqual(module.publicError({ message: 7, code: 42 }), { name: 'Error', message: '' })
	assert.equal(module.publicError('boom'), null)
})

test('the public error bounds its strings without splitting a surrogate pair', async () => {
	const { module } = await load()
	const long = module.publicError({ name: 'N'.repeat(500), message: 'm'.repeat(10_000), code: 'C'.repeat(500) })
	// Lengths only: a failing run must not render a 10,000-character string.
	assert.deepEqual([long.name.length, long.message.length, long.code.length], [64, 200, 64])
	const emoji = module.publicError({ message: 'a'.repeat(199) + '\u{1F600}' })
	assert.equal(emoji.message.length, 199)
	assert.equal(emoji.message.isWellFormed(), true)
})

test('the jobs list stream carries only the projected error', async () => {
	const row = {
		id: 't1', name: 'simulate-work', input: { mode: 'fail-always' }, status: 'failed', result: null,
		error: storedError(), attempts: 3, createdAt: new Date(1000), updatedAt: new Date(2000), fenceExpiresAt: null
	}
	const tasks = { list: async () => [row], counts: async () => ({ pending: 0, running: 0, committed: 0, failed: 1, total: 1 }) }
	const { module } = await load({ tasks, pgClient: true, jobs: { status: 'ok', table: null } })
	const [published] = await module.jobsList()
	assert.deepEqual(published.error, { name: 'Error', message: 'intentional always-fail', code: 'E_DEMO' })
	assert.equal(JSON.stringify(published).includes('redis://'), false)
})
