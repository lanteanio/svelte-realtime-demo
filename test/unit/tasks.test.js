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
 * @param {{ validate?: () => Promise<void>, databaseUrl?: string, directTasksResult?: number | Error, directIdempotencyResult?: number | Error }} [options]
 */
async function load({ validate = async () => {}, databaseUrl = 'postgres://example.invalid/jobs', directTasksResult = 2, directIdempotencyResult = 1 } = {}) {
	const calls = { order: [], runners: 0, destroyedRunners: 0, stores: 0, destroyedStores: 0, lines: [], directTaskPurges: [], directIdempotencyPurges: [], runnerPurges: [] }
	const fakeClient = { fake: 'pg-client' }
	const deps = {
		createPgClient: () => fakeClient,
		createTaskRunner: () => {
			calls.runners++
			calls.order.push('runner')
			return {
				register() {},
				async purgeUser(tenantId, userId) { calls.runnerPurges.push([tenantId, userId]); return 4 },
				destroy() { calls.destroyedRunners++ }
			}
		},
		createIdempotencyStore: () => {
			calls.stores++
			return { purgeUser: async () => 3, destroy() { calls.destroyedStores++ } }
		},
		createRedisFence: () => null,
		env: { DATABASE_URL: databaseUrl },
		databasePool: {}, redis: {}, metrics: {},
		...taskSchema,
		purgeTaskIdentityDirect: async (client, tenantId, userId) => {
			calls.directTaskPurges.push([client, tenantId, userId])
			if (directTasksResult instanceof Error) throw directTasksResult
			return directTasksResult
		},
		purgeIdempotencyDirect: async (client, tenantId, userId) => {
			calls.directIdempotencyPurges.push([client, tenantId, userId])
			if (directIdempotencyResult instanceof Error) throw directIdempotencyResult
			return directIdempotencyResult
		},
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

test('erasure hooks fail closed before activation, delegate while running, and query PostgreSQL directly while stopped', async () => {
	const { module, calls, activate } = await load()
	const idempHook = module.idempotencyStore()
	// Before activateTaskInfrastructure builds pgClient, both hooks fail closed symmetrically.
	await assert.rejects(idempHook.purgeUser(null, 'visitor'), /Job idempotency storage is unavailable/)
	await assert.rejects(module.taskReceiptForget.purgeUser(null, 'visitor'), /Job receipt storage is unavailable/)

	await activate()
	assert.equal(module.idempotencyStore(), idempHook)
	assert.equal(await idempHook.purgeUser(null, 'visitor'), 3)
	assert.equal(await module.taskReceiptForget.purgeUser('acme', 'visitor'), 4)
	assert.deepEqual(calls.runnerPurges, [['acme', 'visitor']])

	// Stopping the runner leaves pgClient active, so both hooks erase directly through PostgreSQL.
	module.destroyTaskInfrastructure()
	assert.equal(await idempHook.purgeUser('acme', 'visitor'), 1)
	assert.equal(await module.taskReceiptForget.purgeUser('acme', 'visitor'), 2)
	assert.equal(calls.directIdempotencyPurges.length, 1)
	assert.equal(calls.directTaskPurges.length, 1)
	assert.deepEqual(calls.directIdempotencyPurges[0].slice(1), ['acme', 'visitor'])
	assert.deepEqual(calls.directTaskPurges[0].slice(1), ['acme', 'visitor'])
})

test('a schema-mismatch stopped runner still erases receipts and idempotency rows via pgClient and surfaces residue errors', async () => {
	const residueErr = Object.assign(new Error('legacy residue'), { code: 'ERASURE_INCOMPLETE', legacyResidue: true, removed: 1 })
	const { module, calls, activate } = await load({
		validate: async () => { throw tasksDiffer() },
		directTasksResult: residueErr,
		directIdempotencyResult: 2
	})
	try {
		await activate()
		assert.equal(module.tasks, null)
		assert.equal(await module.idempotencyStore().purgeUser(null, 'visitor'), 2)
		await assert.rejects(module.taskReceiptForget.purgeUser(null, 'visitor'), { code: 'ERASURE_INCOMPLETE' })
		assert.equal(calls.directIdempotencyPurges.length, 1)
		assert.equal(calls.directTaskPurges.length, 1)
	} finally { module.destroyTaskInfrastructure() }
})

test('without PostgreSQL nothing is built and both erasure hooks are disabled or no-op', async () => {
	const { module, calls, activate } = await load({ databaseUrl: '' })
	await activate()
	assert.deepEqual(calls.order, [])
	assert.deepEqual(module.jobsStatus(), { status: 'disabled', table: null })
	assert.equal(module.idempotencyStore(), null)
	assert.equal(await module.taskReceiptForget.purgeUser(null, 'visitor'), 0)
})
