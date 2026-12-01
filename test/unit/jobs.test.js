import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'

/** Evaluate the real src/live/demos/jobs.js with its imports replaced. */
async function load({ tasks = null, pgClient = null, jobs = { status: 'disabled', table: null }, receiptCounts = { visitorLive: 0, totalLive: 0 }, deletedReceipts = 0 } = {}) {
	const calls = { published: [], queries: [], purgedReceipts: [], countArgs: [] }
	class LiveError extends Error { constructor(code, message) { super(message); this.code = code } }
	const live = Object.assign(handler => handler, {
		stream: (_topic, handler) => handler,
		cron: (_schedule, _topic, handler) => handler
	})
	const deps = {
		createHash,
		live, LiveError,
		TOPICS: { demoJobsList: 'jobs:list', demoJobsStats: 'jobs:stats' },
		tasks,
		pgClient: pgClient && {
			query: async (...args) => {
				calls.queries.push(args)
				return { rowCount: 0 }
			}
		},
		TASKS_TABLE: 'demos_jobs_tasks',
		countLiveTaskReceipts: async (_client, tenantId, userId) => {
			calls.countArgs.push([tenantId, userId])
			return receiptCounts
		},
		purgeTaskReceiptsByName: async (_client, name) => { calls.purgedReceipts.push(name); return deletedReceipts },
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

test('job receipt operations bind the key and owner to the connected visitor and hide the owner from the shared list', async () => {
	const submitted = []
	const lookedUp = []
	const receipt = { taskId: 'regression-job', dedupExpiresAt: 12345 }
	const options = { durationMs: 400, mode: 'succeed', idempotencyKey: 'same-tab-key' }
	const tasks = {
		async enqueueOnce(name, args) { submitted.push(args); return receipt },
		async lookupEnqueueReceipt(name, args) { lookedUp.push(args); return null },
		async list() { return [{ id: receipt.taskId, input: submitted[0].input }] },
		async counts() { return { total: 1 } }
	}
	const { module, ctx, calls } = await load({ tasks, pgClient: true })
	const first = { ...ctx, tenantId: 'a', user: { id: 'alice' } }
	const another = { ...ctx, tenantId: 'a', user: { id: 'bob' } }
	const otherTenant = { ...first, tenantId: 'b' }
	const { receiptScope } = await module.myJobsState(first)
	const args = { ...options, receiptScope, tenantId: 'untrusted', owner: { tenantId: 'untrusted', userId: 'bob' } }
	assert.deepEqual(await module.enqueueJob(first, args), { ok: true, ...receipt })
	assert.deepEqual(submitted[0].input.owner, { tenantId: 'a', userId: 'alice' })
	assert.equal(submitted[0].tenantId, 'a')
	assert.deepEqual(calls.published[0][2][0].input, { durationMs: 400, mode: 'succeed' })
	assert.equal(await module.lookupJobReceipt(first, args), null)
	assert.equal(lookedUp[0].idempotencyKey, submitted[0].idempotencyKey)
	for (const visitor of [another, otherTenant]) {
		await assert.rejects(module.lookupJobReceipt(visitor, args), { code: 'SCOPE_CHANGED' })
		await assert.rejects(module.enqueueJob(visitor, args), { code: 'SCOPE_CHANGED' })
	}
	await module.enqueueJob(another, options)
	assert.notEqual(submitted[1].idempotencyKey, submitted[0].idempotencyKey)
	assert.equal(lookedUp.length, 1)
})

test('an uncertain submission stays recoverable and a post-commit refresh failure preserves the receipt', async () => {
	const args = { idempotencyKey: 'tab', durationMs: 400, mode: 'succeed' }
	let failure = ''
	const receipt = { taskId: 'confirmed', dedupExpiresAt: 12345 }
	const tasks = {
		async enqueueOnce() {
			if (failure) throw Object.assign(new Error('store'), { code: failure })
			return receipt
		},
		async list() { throw new Error('list refresh failed') }
	}
	const { module, ctx } = await load({ tasks, pgClient: true })
	const visitor = { ...ctx, user: { id: 'alice' } }
	for (const code of ['TASK_ENQUEUE_OUTCOME_UNKNOWN', 'TASK_ENQUEUE_UNSETTLED']) {
		failure = code
		await assert.rejects(module.enqueueJob(visitor, args), { code: 'ENQUEUE_UNCONFIRMED' })
	}
	failure = 'TASK_ENQUEUE_CONFLICT'
	await assert.rejects(module.enqueueJob(visitor, args), { code: 'CONFLICT' })
	failure = ''
	assert.deepEqual(await module.enqueueJob(visitor, args), { ok: true, ...receipt })
})

test('receipt lifetime is bounded to 10 minutes, capacity blocks new keys while allowing retries, and purge deletes demo receipts', async () => {
	const receipt = { taskId: 'existing-task', dedupExpiresAt: Date.now() + 60_000 }
	let existing = null
	const submitted = []
	const tasks = {
		async enqueueOnce(_name, args) { submitted.push(args); return receipt },
		async lookupEnqueueReceipt() { return existing },
		async list() { return [] },
		async counts() { return { pending: 0, running: 0, committed: 0, failed: 0, total: 0 } }
	}
	const { module, ctx, calls } = await load({
		tasks,
		pgClient: true,
		receiptCounts: { visitorLive: 32, totalLive: 32 },
		deletedReceipts: 7
	})
	const visitor = { ...ctx, tenantId: 'acme', user: { id: 'alice' } }
	const state = await module.myJobsState(visitor)
	assert.equal(state.receiptLifetimeMs, 10 * 60 * 1000)

	// At capacity, a brand-new key is rejected FULL without touching enqueueOnce.
	await assert.rejects(module.enqueueJob(visitor, { idempotencyKey: 'brand-new', durationMs: 400, mode: 'succeed' }), { code: 'FULL' })
	assert.equal(submitted.length, 0)

	// At capacity, retrying an already-recorded key still succeeds via enqueueOnce.
	existing = receipt
	assert.deepEqual(await module.enqueueJob(visitor, { idempotencyKey: 'already-recorded', durationMs: 400, mode: 'succeed' }), { ok: true, ...receipt })
	assert.equal(submitted.length, 1)
	assert.equal(submitted[0].dedupTtlMs, 10 * 60 * 1000)

	// Scheduled purge deletes simulate-work rows and simulate-work receipts.
	const purged = await module.purge(ctx)
	assert.deepEqual(calls.purgedReceipts, ['simulate-work'])
	assert.equal(purged.deletedReceipts, 7)
})
