import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createPgClient } from 'svelte-adapter-uws-extensions/postgres'
import { createTaskRunner } from 'svelte-adapter-uws-extensions/postgres/tasks'
import { loadMigrations } from '../../scripts/migration-files.mjs'
import { TaskSchemaError, createTaskSchemaWatch, validateTaskSchema } from '../../src/lib/server/task-schema.js'

const connectionString = process.env.POSTGRES_TEST_DATABASE_URL
assert.ok(connectionString, 'POSTGRES_TEST_DATABASE_URL must name a disposable PostgreSQL database')
const root = fileURLToPath(new URL('../../', import.meta.url))
const admin = new pg.Pool({ connectionString })
const schemas = []
const pools = []
let migrations

/**
 * A schema of its own, migrated up to `through` (exclusive, by file name) and
 * then changed by `alter`. Selected through the connection's search_path, as
 * in the note-undo suite.
 */
async function schemaWith({ through = null, alter = [] } = {}) {
	const name = `jobs_${crypto.randomUUID().replaceAll('-', '')}`
	await admin.query(`CREATE SCHEMA ${name}`)
	schemas.push(name)
	const pool = new pg.Pool({ connectionString, options: `-c search_path=${name}` })
	pools.push(pool)
	for (const migration of migrations.filter(({ name: file }) => through === null || file < through)) await pool.query(migration.sql)
	for (const statement of alter) await pool.query(statement)
	return { name, pool, client: createPgClient({ pool }) }
}

async function differences(client) {
	const error = await validateTaskSchema(client).then(() => null, (failure) => failure)
	assert.ok(error instanceof TaskSchemaError, `expected a TaskSchemaError, got ${error}`)
	return error.differences
}

before(async () => {
	migrations = await loadMigrations()
})

after(async () => {
	await Promise.all(pools.map((pool) => pool.end()))
	for (const name of schemas) await admin.query(`DROP SCHEMA ${name} CASCADE`)
	await admin.end()
})

test('the migrated jobs schema runs a traced task with automatic DDL disabled', async () => {
	const { pool, client } = await schemaWith()
	const tasks = createTaskRunner(client, {
		table: 'demos_jobs_tasks', autoMigrate: false,
		recoveryInterval: 0, dispatchInterval: 0, cleanupInterval: 0
	})
	try {
		const traceContext = {
			traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
			tracestate: 'demo=sample'
		}
		tasks.register('schema-check', async (ctx) => ({ value: ctx.input.value }))
		assert.deepEqual(await tasks.run('schema-check', { input: { value: 37 }, traceContext }), { value: 37 })
		const { rows: [row] } = await pool.query('SELECT status, result, traceparent, tracestate FROM demos_jobs_tasks')
		assert.equal(row.status, 'committed')
		assert.deepEqual(row.result, { value: 37 })
		assert.equal(row.traceparent, traceContext.traceparent)
		assert.equal(row.tracestate, traceContext.tracestate)
	} finally { tasks.destroy() }
})

test('the comparison accepts the migrated job tables', async (t) => {
	const { client } = await schemaWith()
	let queries = 0
	const counted = { ...client, query: (...args) => { queries++; return client.query(...args) } }
	const started = performance.now()
	await validateTaskSchema(/** @type {any} */ (counted))
	t.diagnostic(`one comparison of both job tables: ${queries} catalog queries, ${Math.round(performance.now() - started)} ms`)
})

test('a tasks table behind the extension is reported as that table alone', async () => {
	const { client } = await schemaWith({ alter: ['ALTER TABLE demos_jobs_tasks DROP COLUMN traceparent'] })
	const found = await differences(client)
	assert.deepEqual(found.map(({ table }) => table), ['demos_jobs_tasks'])
	assert.match(found[0].difference, /missing expected column traceparent/)
})

test('an idempotency table behind the extension is reported as that table alone', async () => {
	const { client } = await schemaWith({ alter: ['ALTER TABLE demos_jobs_idempotency DROP COLUMN owner_token'] })
	const found = await differences(client)
	assert.deepEqual(found.map(({ table }) => table), ['demos_jobs_idempotency'])
	assert.match(found[0].difference, /missing expected column owner_token/)
})

test('tables migrated only through 004 differ on both tables', async () => {
	const { pool, client } = await schemaWith({ through: '005' })
	const { rows } = await pool.query(`SELECT to_regclass('demos_jobs_tasks') IS NOT NULL AS tasks,
		to_regclass('demos_jobs_idempotency') IS NOT NULL AS idempotency`)
	assert.deepEqual(rows[0], { tasks: true, idempotency: true })
	assert.deepEqual((await differences(client)).map(({ table }) => table), ['demos_jobs_tasks', 'demos_jobs_idempotency'])
})

test('a schema ahead by one extra check keeps the runner stopped without failing activation', async () => {
	const { client } = await schemaWith({ alter: ['ALTER TABLE demos_jobs_tasks ADD CONSTRAINT chk_demos_jobs_tasks_next CHECK (attempts < 1000000)'] })
	const found = await differences(client)
	assert.deepEqual(found.map(({ table }) => table), ['demos_jobs_tasks'])
	assert.match(found[0].difference, /unexpected or incompatible check chk_demos_jobs_tasks_next/)

	let starts = 0
	const lines = []
	const watch = createTaskSchemaWatch({ check: () => validateTaskSchema(client), start: () => { starts++ }, stop: () => {}, log: (line) => lines.push(line) })
	try {
		await watch.activate()
		assert.equal(starts, 0)
		assert.deepEqual(watch.status(), { status: 'schema-mismatch', table: 'demos_jobs_tasks' })
		assert.equal(lines.length, 1)
	} finally { watch.destroy() }
})

test('a column renamed under a running runner stops it, and the runner returns when the table matches again', async () => {
	const { pool, client } = await schemaWith()
	const runners = new Set()
	let built = 0
	const watch = createTaskSchemaWatch({
		check: () => validateTaskSchema(client),
		start: () => {
			built++
			runners.add(createTaskRunner(client, { table: 'demos_jobs_tasks', autoMigrate: false, recoveryInterval: 200, dispatchInterval: 200, cleanupInterval: 0 }))
		},
		stop: () => { for (const runner of runners) runner.destroy(); runners.clear() },
		log: () => {}
	})
	const seen = []
	try {
		await watch.activate()
		seen.push([watch.status().status, runners.size])
		for (const statement of [
			'ALTER TABLE demos_jobs_tasks RENAME COLUMN traceparent TO traceparent_moved',
			'ALTER TABLE demos_jobs_tasks RENAME COLUMN traceparent_moved TO traceparent',
			'ALTER TABLE demos_jobs_tasks RENAME COLUMN traceparent TO traceparent_moved'
		]) {
			await pool.query(statement)
			await watch.recheck()
			seen.push([watch.status().status, runners.size])
		}
	} finally { watch.destroy() }
	assert.deepEqual(seen, [['ok', 1], ['schema-mismatch', 0], ['ok', 1], ['schema-mismatch', 0]])
	assert.equal(built, 2)
	// Every connection the runners and the comparisons took is back in the pool.
	assert.equal(pool.totalCount, pool.idleCount)
})

test('the cleanup sweep deletes an expired enqueue receipt on the migrated schema', async () => {
	const { pool, client } = await schemaWith()
	const now = Date.now()
	await pool.query(`INSERT INTO demos_jobs_tasks_receipts (scope, svti_tasks_id, input, created_at, dedup_expires_at)
		VALUES ('expired', gen_random_uuid(), '{}', $1, $2), ('live', gen_random_uuid(), '{}', $1, $3)`, [now - 120_000, now - 60_000, now + 600_000])
	const results = []
	const metrics = {
		counter: (name) => ({ inc: (labels) => { if (name === 'postgres_cleanup_runs_total') results.push(labels) } }),
		histogram: () => ({ observe() {} }),
		gauge: () => ({ set() {}, inc() {}, dec() {} })
	}
	const tasks = createTaskRunner(client, {
		table: 'demos_jobs_tasks', autoMigrate: false,
		recoveryInterval: 0, dispatchInterval: 0, cleanupInterval: 20, metrics
	})
	try {
		const deadline = Date.now() + 5_000
		while (!results.some(({ store }) => store === 'tasks') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
	} finally { tasks.destroy() }
	const passes = results.filter(({ store }) => store === 'tasks')
	assert.ok(passes.length > 0, 'a cleanup pass ran')
	assert.equal(passes.some(({ result }) => result === 'error'), false, JSON.stringify(passes))
	const { rows } = await pool.query('SELECT scope FROM demos_jobs_tasks_receipts ORDER BY scope')
	assert.deepEqual(rows.map(({ scope }) => scope), ['live'])
})

function checkScript(schema) {
	return spawnSync(process.execPath, ['scripts/check-jobs-schema.mjs'], {
		cwd: root, encoding: 'utf8', timeout: 30_000,
		env: { ...process.env, DATABASE_URL: connectionString, PGOPTIONS: `-c search_path=${schema}` }
	})
}

test('the deploy check passes the migrated schema and refuses one ahead, naming table, difference and migrations', async () => {
	const migrated = await schemaWith()
	const pass = checkScript(migrated.name)
	assert.equal(pass.status, 0, pass.stdout + pass.stderr)

	const ahead = await schemaWith({ alter: ['ALTER TABLE demos_jobs_tasks ADD CONSTRAINT chk_demos_jobs_tasks_next CHECK (attempts < 1000000)'] })
	const refused = checkScript(ahead.name)
	assert.equal(refused.status, 1, refused.stdout + refused.stderr)
	assert.match(refused.stderr, /demos_jobs_tasks: postgres schema: unexpected or incompatible check chk_demos_jobs_tasks_next/)
	assert.match(refused.stderr, /migrations\//)
})

test('the deploy check runs read-only', async () => {
	const { name, pool } = await schemaWith()
	const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
		import { openReadOnlyPool } from './scripts/check-jobs-schema.mjs'
		const pool = await openReadOnlyPool(process.env.DATABASE_URL)
		try { await pool.query("INSERT INTO demos_jobs_tasks_receipts (scope, svti_tasks_id, input, created_at, dedup_expires_at) VALUES ('w', gen_random_uuid(), '{}', 1, 2)") }
		catch (error) { console.log(error.code) }
		finally { await pool.end() }
	`], { cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, DATABASE_URL: connectionString, PGOPTIONS: `-c search_path=${name}` } })
	// 25006: read_only_sql_transaction.
	assert.equal(result.stdout.trim(), '25006', result.stdout + result.stderr)
	assert.equal(Number((await pool.query('SELECT count(*) AS n FROM demos_jobs_tasks_receipts')).rows[0].n), 0)
})
