import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import pg from 'pg'
import { createPgClient } from 'svelte-adapter-uws-extensions/postgres'
import { createTaskRunner } from 'svelte-adapter-uws-extensions/postgres/tasks'
import { loadMigrations } from '../../scripts/migration-files.mjs'
import { validateTaskSchema } from '../../src/lib/server/task-schema.js'

const connectionString = process.env.POSTGRES_TEST_DATABASE_URL
assert.ok(connectionString, 'POSTGRES_TEST_DATABASE_URL must name a disposable PostgreSQL database')
const schema = `jobs_${crypto.randomUUID().replaceAll('-', '')}`
// The jobs tables as they stood before the trace context, tenant identity and
// enqueue receipt migrations: every table exists, columns are missing.
const staleSchema = `jobs_stale_${crypto.randomUUID().replaceAll('-', '')}`
const admin = new pg.Pool({ connectionString })
const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` })
const stalePool = new pg.Pool({ connectionString, options: `-c search_path=${staleSchema}` })
let tasks

before(async () => {
	await admin.query(`CREATE SCHEMA ${schema}`)
	await admin.query(`CREATE SCHEMA ${staleSchema}`)
	const migrations = await loadMigrations()
	for (const migration of migrations) await pool.query(migration.sql)
	for (const migration of migrations.filter(({ name }) => name < '005')) await stalePool.query(migration.sql)
	tasks = createTaskRunner(createPgClient({ pool }), {
		table: 'demos_jobs_tasks', autoMigrate: false,
		recoveryInterval: 0, dispatchInterval: 0, cleanupInterval: 0
	})
})

after(async () => {
	tasks?.destroy()
	await pool.end()
	await stalePool.end()
	await admin.query(`DROP SCHEMA ${schema} CASCADE`)
	await admin.query(`DROP SCHEMA ${staleSchema} CASCADE`)
	await admin.end()
})

test('the migrated jobs schema runs a traced task with automatic DDL disabled', async () => {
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
})

test('the boot schema check accepts the migrated job tables', async () => {
	await validateTaskSchema(createPgClient({ pool }))
})

test('the boot schema check refuses job tables that lack columns the runner queries', async () => {
	const { rows } = await stalePool.query(`SELECT to_regclass('demos_jobs_tasks') IS NOT NULL AS tasks,
		to_regclass('demos_jobs_idempotency') IS NOT NULL AS idempotency`)
	assert.deepEqual(rows[0], { tasks: true, idempotency: true })
	await assert.rejects(validateTaskSchema(createPgClient({ pool: stalePool })), /^Error: postgres schema: /)
})
