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
