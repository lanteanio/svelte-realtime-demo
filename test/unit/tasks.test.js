import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import * as taskSchema from '../../src/lib/server/task-schema.js'

const tasksDiffer = () => new taskSchema.TaskSchemaError([
	{ table: 'demos_jobs_tasks', difference: 'postgres schema: unexpected or incompatible check chk_demos_jobs_tasks_next' }
])

/**
 * Evaluate the real src/lib/server/tasks.js with its imports replaced: the
 * schema watch is the real one, the comparison and the extension factories
 * are recorded fakes.
 */
async function load({ validate = async () => {}, databaseUrl = 'postgres://example.invalid/jobs' } = {}) {
	const calls = { order: [], runners: 0, destroyedRunners: 0, stores: 0, destroyedStores: 0, lines: [] }
	const deps = {
		createPgClient: () => ({ fake: 'pg-client' }),
		createTaskRunner: () => {
			calls.runners++
			calls.order.push('runner')
			return { register() {}, destroy() { calls.destroyedRunners++ } }
		},
		createIdempotencyStore: () => {
			calls.stores++
			return { purgeUser: async () => 3, destroy() { calls.destroyedStores++ } }
		},
		createRedisFence: () => null,
		env: { DATABASE_URL: databaseUrl },
		databasePool: {}, redis: {}, metrics: {},
		...taskSchema,
		validateTaskSchema: async () => { calls.order.push('check'); return validate() }
	}
	let source = readFileSync(new URL('../../src/lib/server/tasks.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter(node => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = `tasksTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	let module
	try {
		module = await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${source}`).toString('base64'))
	} finally { delete globalThis[key] }
	const activate = async () => {
		const original = console.error
		console.error = (...args) => calls.lines.push(args.join(' '))
		try { await module.activateTaskInfrastructure() } finally { console.error = original }
	}
	return { module, calls, activate }
}

test('a job table difference at boot resolves startup, builds no runner and names the table once', async () => {
	const { module, calls, activate } = await load({ validate: async () => { throw tasksDiffer() } })
	try {
		await activate()
		assert.deepEqual([calls.runners, calls.stores], [0, 0])
		assert.equal(module.tasks, null)
		assert.deepEqual(module.jobsStatus(), { status: 'schema-mismatch', table: 'demos_jobs_tasks' })
		assert.equal(calls.lines.length, 1)
		assert.match(calls.lines[0], /demos_jobs_tasks: postgres schema: unexpected or incompatible check chk_demos_jobs_tasks_next/)
		assert.match(calls.lines[0], /migrations\//)
	} finally { module.destroyTaskInfrastructure() }
})

test('a matching schema builds the runner only after the comparison', async () => {
	const { module, calls, activate } = await load()
	try {
		await activate()
		assert.deepEqual(calls.order, ['check', 'runner'])
		assert.deepEqual([calls.runners, calls.stores], [1, 1])
		assert.notEqual(module.tasks, null)
		assert.deepEqual(module.jobsStatus(), { status: 'ok', table: null })
	} finally { module.destroyTaskInfrastructure() }
	assert.deepEqual([calls.destroyedRunners, calls.destroyedStores], [1, 1])
	assert.equal(module.tasks, null)
})

test('a comparison that could not run at boot neither rejects startup nor builds the runner', async () => {
	const { module, calls, activate } = await load({ validate: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) } })
	try {
		await activate()
		assert.deepEqual([calls.runners, calls.stores], [0, 0])
		assert.deepEqual(module.jobsStatus(), { status: 'checking', table: null })
	} finally { module.destroyTaskInfrastructure() }
})

test('the erasure hook stays the same object and reaches whichever idempotency store exists', async () => {
	const { module, activate } = await load()
	const hook = module.idempotencyStore()
	assert.equal(await hook.purgeUser(null, 'visitor'), 0, 'no store before the runner starts')
	await activate()
	assert.equal(module.idempotencyStore(), hook)
	assert.equal(await hook.purgeUser(null, 'visitor'), 3)
	module.destroyTaskInfrastructure()
	assert.equal(await hook.purgeUser(null, 'visitor'), 0)
})

test('without PostgreSQL nothing is built and the jobs component is disabled', async () => {
	const { module, calls, activate } = await load({ databaseUrl: '' })
	await activate()
	assert.deepEqual(calls.order, [])
	assert.deepEqual(module.jobsStatus(), { status: 'disabled', table: null })
	assert.equal(module.idempotencyStore(), null)
})
