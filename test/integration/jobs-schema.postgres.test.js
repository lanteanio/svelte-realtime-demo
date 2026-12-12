import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createPgClient } from 'svelte-adapter-uws-extensions/postgres'
import { createTaskRunner } from 'svelte-adapter-uws-extensions/postgres/tasks'
import { loadMigrations } from '../../scripts/migration-files.mjs'
import { admitJobReceipt, purgeExpiredJobAdmissions, RECEIPT_MS, RECEIPT_PERMIT_REJECTION } from '../../src/lib/server/job-receipt-admission.js'
import {
	TaskSchemaError,
	createTaskSchemaWatch,
	purgeIdempotencyDirect,
	purgeTaskIdentityDirect,
	purgeExpiredTaskReceipts,
	validateTaskSchema
} from '../../src/lib/server/task-schema.js'

const connectionString = process.env.POSTGRES_TEST_DATABASE_URL
assert.ok(connectionString, 'POSTGRES_TEST_DATABASE_URL must name a disposable PostgreSQL database')
const root = fileURLToPath(new URL('../../', import.meta.url))
const admin = new pg.Pool({ connectionString })
const schemas = []
const pools = []
let migrations

/**
 * A schema of its own, migrated up to `through` (exclusive, by file name),
 * without the migrations whose names start with an entry of `skip`, and then
 * changed by `alter`. Selected through the connection's search_path, as in
 * the note-undo suite.
 */
async function schemaWith({ through = null, skip = [], alter = [] } = {}) {
	const name = `jobs_${crypto.randomUUID().replaceAll('-', '')}`
	await admin.query(`CREATE SCHEMA ${name}`)
	schemas.push(name)
	const pool = new pg.Pool({ connectionString, options: `-c search_path=${name}` })
	pools.push(pool)
	const applied = migrations.filter(({ name: file }) => (through === null || file < through) && !skip.some(prefix => file.startsWith(prefix)))
	for (const migration of applied) await pool.query(migration.sql)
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

/** The SQL of the migration whose name starts with `prefix`. */
function migrationSql(prefix) {
	return migrations.find(({ name }) => name.startsWith(prefix)).sql
}

test('the comparison requires the demo job receipt admissions migration', async () => {
	const { client } = await schemaWith({ skip: ['009_'] })
	assert.deepEqual((await differences(client)).map(({ table }) => table), ['demos_jobs_receipt_admissions'])
})

test('the comparison rejects a disabled task insert guard or incompatible permit column', async () => {
	for (const alteration of [
		'ALTER TABLE demos_jobs_tasks DISABLE TRIGGER demos_jobs_receipt_admission_insert',
		'ALTER TABLE demos_jobs_receipt_admissions ALTER COLUMN permit_id DROP NOT NULL'
	]) {
		const { client } = await schemaWith({ alter: [alteration] })
		assert.deepEqual((await differences(client)).map(({ table }) => table), ['demos_jobs_receipt_admissions'])
	}
})

test('the comparison requires the pending capacity migration', async () => {
	const { client } = await schemaWith({ skip: ['012_'] })
	const found = await differences(client)
	assert.deepEqual(found.map(({ table }) => table), ['demos_jobs_tasks'])
	assert.match(found[0].difference, /missing expected column pending_input_bytes/)
})

test('the pending capacity migration counts the pending tasks already in the table', async () => {
	const { pool, client } = await schemaWith({ skip: ['012_'] })
	const insert = `INSERT INTO demos_jobs_tasks (svti_tasks_id, name, input, status, fence, fence_expires_at, identity_version, tenant_id, user_id, svti_idempotency_key)
		VALUES (gen_random_uuid(), 'simulate-work', $1, $2, gen_random_uuid(), now(), $3, $4, $5, $6)`
	const input = { durationMs: 400, mode: 'succeed' }
	await pool.query(insert, [input, 'pending', 1, null, 'visitor', null])
	await pool.query(insert, [input, 'pending', 1, 'acme', 'visitor', null])
	// A caller key keeps this legacy row unstamped (see 007).
	await pool.query(insert, [input, 'pending', null, null, null, 'legacy-caller-key'])
	await pool.query(insert, [input, 'committed', 1, null, 'visitor', null])
	await pool.query(migrationSql('012_'))
	await validateTaskSchema(client)
	const stored = await pool.query("SELECT sum(octet_length(convert_to(input::text, 'UTF8')))::int AS bytes FROM demos_jobs_tasks WHERE status = 'pending'")
	const { rows } = await pool.query("SELECT records::int, input_bytes::int FROM demos_jobs_tasks_pending WHERE scope = 'g'")
	assert.deepEqual(rows, [{ records: 3, input_bytes: stored.rows[0].bytes }])
	const scopes = await pool.query("SELECT count(*)::int AS n, sum(records)::int AS records FROM demos_jobs_tasks_pending WHERE scope <> 'g'")
	// The untenanted visitor and the acme visitor each have a tenant and a
	// user scope; the unstamped row counts under the legacy tenant scope only.
	assert.deepEqual(scopes.rows, [{ n: 5, records: 5 }])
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

test('upgrade and mixed workers qualify only demonstrably anonymous legacy simulations', async () => {
	// The installed runner needs the pending capacity tables of 012 to enqueue.
	const { pool, client } = await schemaWith({ through: '007', alter: [migrationSql('012_')] })
	const options = { table: 'demos_jobs_tasks', autoMigrate: false, recoveryInterval: 0, dispatchInterval: 0, cleanupInterval: 0 }
	const old = createTaskRunner(client, options)
	const owned = createTaskRunner(client, { ...options, forgetIdentity: input => input.owner })
	const name = 'simulate-work'
	const input = { durationMs: 400, mode: 'succeed' }
	const owner = { tenantId: 'mercury', userId: 'visitor' }
	try {
		const before = await old.enqueue(name, { input })
		// The previous browser generated a fresh UUID on every submission.
		// The previous server also allowed callers to supply their own UUID.
		const browserKey = crypto.randomUUID()
		const browserJob = await old.enqueue(name, { input, idempotencyKey: browserKey })
		await pool.query(migrations.find(m => m.name.startsWith('007_')).sql)
		const during = await old.enqueue(name, { input })
		const receipt = await owned.enqueueOnce(name, { input: { ...input, owner }, tenantId: owner.tenantId, idempotencyKey: 'owned' })
		const oldBrowserRow = (await pool.query('SELECT svti_idempotency_key, identity_version FROM demos_jobs_tasks WHERE svti_tasks_id = $1', [browserJob])).rows[0]
		assert.deepEqual(oldBrowserRow, { svti_idempotency_key: browserKey, identity_version: null })
		await assert.rejects(owned.purgeUser(owner.tenantId, owner.userId), { code: 'ERASURE_INCOMPLETE', removed: 2 })
		await pool.query("UPDATE demos_jobs_tasks SET status = 'committed', updated_at = now() - interval '20 minutes' WHERE svti_tasks_id = $1", [browserJob])
		const cleaner = createTaskRunner(client, { ...options, rowTtl: 600, cleanupInterval: 25 })
		try {
			const deadline = Date.now() + 5000
			while ((await pool.query('SELECT 1 FROM demos_jobs_tasks WHERE svti_tasks_id = $1', [browserJob])).rowCount > 0) {
				assert.ok(Date.now() < deadline, 'the installed cleanup sweep must reclaim the historical keyed row')
				await new Promise(resolve => setTimeout(resolve, 25))
			}
		} finally { cleaner.destroy() }
		assert.equal(await owned.purgeUser(owner.tenantId, owner.userId), 0)
		const survivors = await pool.query('SELECT svti_tasks_id, identity_version, user_id FROM demos_jobs_tasks ORDER BY created_at')
		assert.deepEqual(survivors.rows, [before, during].map(id => ({ svti_tasks_id: id, identity_version: 1, user_id: null })))
		assert.equal(await owned.lookupEnqueueReceipt(name, { tenantId: owner.tenantId, idempotencyKey: 'owned' }), null)
		assert.ok(receipt.taskId)

		// A user-supplied historical key or additional input could identify
		// someone. Neither can be assigned to an owner by this application.
		await old.enqueue(name, { input, idempotencyKey: 'legacy-caller-key' })
		await old.enqueue(name, { input: { ...input, owner } })
		await assert.rejects(owned.purgeUser(owner.tenantId, owner.userId), { code: 'ERASURE_INCOMPLETE' })
		assert.equal((await pool.query('SELECT count(*) FROM demos_jobs_tasks WHERE identity_version IS NULL')).rows[0].count, '2')
	} finally { old.destroy(); owned.destroy() }
})

test('durable receipts outlive task cleanup, isolate tenants, expire, and erase with their owner', async () => {
	const { pool, client } = await schemaWith()
	const tasks = createTaskRunner(client, {
		table: 'demos_jobs_tasks', autoMigrate: false,
		forgetIdentity: input => input.owner,
		recoveryInterval: 0, dispatchInterval: 0, cleanupInterval: 0
	})
	const name = 'receipt-test'
	const owner = { tenantId: 'mercury', userId: 'visitor' }
	const query = { tenantId: owner.tenantId, idempotencyKey: 'same-submission' }
	const options = { ...query, input: { durationMs: 400, mode: 'succeed', owner } }
	try {
		tasks.register(name, async () => 'ok')
		const [first, repeated] = await Promise.all([tasks.enqueueOnce(name, options), tasks.enqueueOnce(name, options)])
		assert.deepEqual(repeated, first)
		assert.equal((await pool.query('SELECT count(*) AS n FROM demos_jobs_tasks')).rows[0].n, '1')
		assert.equal(await tasks.lookupEnqueueReceipt(name, { ...query, tenantId: 'venus' }), null)
		await assert.rejects(tasks.enqueueOnce(name, { ...options, input: { ...options.input, durationMs: 700 } }), { code: 'TASK_ENQUEUE_CONFLICT' })
		await pool.query('DELETE FROM demos_jobs_tasks WHERE name = $1', [name])
		assert.deepEqual(await tasks.lookupEnqueueReceipt(name, query), first)
		assert.deepEqual(await tasks.enqueueOnce(name, options), first)
		assert.equal(await tasks.purgeUser('venus', owner.userId), 0)
		assert.equal(await tasks.purgeUser(owner.tenantId, owner.userId), 1)
		assert.equal(await tasks.lookupEnqueueReceipt(name, query), null)

		const expired = await tasks.enqueueOnce(name, { ...options, dedupTtlMs: 5 })
		const end = Date.now() + 2000
		while (Date.now() < end && await tasks.lookupEnqueueReceipt(name, query)) {
			await new Promise(resolve => setTimeout(resolve, 10))
		}
		assert.equal(await tasks.lookupEnqueueReceipt(name, query), null)
		const next = await tasks.enqueueOnce(name, options)
		assert.notEqual(next.taskId, expired.taskId)
		assert.equal(await tasks.purgeUser(owner.tenantId, owner.userId), 3)
	} finally { tasks.destroy() }
})

test('direct erasure works on a schema-ahead rollback database and enforces legacy residue refusal', async () => {
	const { pool, client } = await schemaWith()
	const tasks = createTaskRunner(client, {
		table: 'demos_jobs_tasks', autoMigrate: false,
		forgetIdentity: input => input.owner,
		recoveryInterval: 0, dispatchInterval: 0, cleanupInterval: 0
	})
	const name = 'simulate-work'
	const alice = { tenantId: 'acme', userId: 'alice' }
	const bob = { tenantId: 'acme', userId: 'bob' }
	const carol = { tenantId: null, userId: 'carol' }
	try {
		await tasks.enqueueOnce(name, { tenantId: alice.tenantId, idempotencyKey: 'a1', input: { durationMs: 400, mode: 'succeed', owner: alice } })
		await tasks.enqueueOnce(name, { tenantId: bob.tenantId, idempotencyKey: 'b1', input: { durationMs: 400, mode: 'succeed', owner: bob } })
		await tasks.enqueueOnce(name, { tenantId: null, idempotencyKey: 'c1', input: { durationMs: 400, mode: 'succeed', owner: carol } })
		await pool.query(
			`INSERT INTO demos_jobs_idempotency (svti_idempotency_key, status, expires_at, user_id, tenant_id, owner_token)
			 VALUES ('k-alice', 'committed', now() + interval '1 hour', 'alice', 'acme', 'tok-a'),
			        ('k-bob', 'committed', now() + interval '1 hour', 'bob', 'acme', 'tok-b'),
			        ('k-carol', 'committed', now() + interval '1 hour', 'carol', NULL, 'tok-c')`
		)
	} finally { tasks.destroy() }

	// Move schema ahead so validateTaskSchema refuses to start the runner (rollback state).
	await pool.query('ALTER TABLE demos_jobs_tasks ADD CONSTRAINT chk_demos_jobs_tasks_future CHECK (attempts < 1000000)')
	assert.equal((await differences(client)).length, 1)

	// Direct erasure handles both tenanted and untenanted scopes and leaves other owners intact.
	assert.equal(await purgeTaskIdentityDirect(client, 'acme', 'alice'), 2)
	assert.equal(await purgeIdempotencyDirect(client, 'acme', 'alice'), 1)
	assert.equal(await purgeTaskIdentityDirect(client, null, 'carol'), 2)
	assert.equal(await purgeIdempotencyDirect(client, null, 'carol'), 1)
	assert.equal(Number((await pool.query("SELECT count(*) AS n FROM demos_jobs_tasks WHERE user_id IN ('alice', 'carol')")).rows[0].n), 0)
	assert.equal(Number((await pool.query("SELECT count(*) AS n FROM demos_jobs_tasks_receipts WHERE user_id IN ('alice', 'carol')")).rows[0].n), 0)
	assert.equal(Number((await pool.query("SELECT count(*) AS n FROM demos_jobs_idempotency WHERE user_id IN ('alice', 'carol')")).rows[0].n), 0)
	assert.equal(Number((await pool.query("SELECT count(*) AS n FROM demos_jobs_tasks WHERE user_id = 'bob'")).rows[0].n), 1)
	assert.equal(Number((await pool.query("SELECT count(*) AS n FROM demos_jobs_tasks_receipts WHERE user_id = 'bob'")).rows[0].n), 1)
	assert.equal(Number((await pool.query("SELECT count(*) AS n FROM demos_jobs_idempotency WHERE user_id = 'bob'")).rows[0].n), 1)

	// Unqualified legacy row forces ERASURE_INCOMPLETE (with erasureIncomplete: true) while committing bob's eligible deletions.
	await pool.query(
		`INSERT INTO demos_jobs_tasks (svti_tasks_id, name, input, svti_idempotency_key, status, fence, fence_expires_at, attempts)
		 VALUES (gen_random_uuid(), 'simulate-work', '{"durationMs":400,"mode":"succeed"}'::jsonb, 'legacy-key', 'pending', gen_random_uuid(), now(), 0)`
	)
	await assert.rejects(
		purgeTaskIdentityDirect(client, 'acme', 'bob'),
		{ code: 'ERASURE_INCOMPLETE', erasureIncomplete: true, legacyResidue: true, removed: 2 }
	)
	assert.equal(Number((await pool.query("SELECT count(*) AS n FROM demos_jobs_tasks WHERE user_id = 'bob'")).rows[0].n), 0)
	assert.equal(Number((await pool.query("SELECT count(*) AS n FROM demos_jobs_tasks_receipts WHERE user_id = 'bob'")).rows[0].n), 0)
})

test('direct job erasure removes the same scoped rows and receipts as the runner', async () => {
	const { client, pool } = await schemaWith()
	const tasks = createTaskRunner(client, {
		table: 'demos_jobs_tasks', autoMigrate: false, forgetIdentity: input => input.owner,
		recoveryInterval: 0, dispatchInterval: 0, cleanupInterval: 0
	})
	try {
		for (const userId of ['direct-owner', 'runner-owner']) {
			for (const tenantId of [null, 'acme', 'globex']) {
				await tasks.enqueueOnce('simulate-work', {
					tenantId, idempotencyKey: `${userId}-${tenantId}`,
					input: { durationMs: 400, mode: 'succeed', owner: { tenantId, userId } }
				})
			}
		}
		const direct = await purgeTaskIdentityDirect(client, 'acme', 'direct-owner')
		const runner = await tasks.purgeUser('acme', 'runner-owner')
		assert.equal(direct, 2)
		assert.equal(runner, direct)
		for (const table of ['demos_jobs_tasks', 'demos_jobs_tasks_receipts']) {
			const { rows } = await pool.query(`SELECT user_id, tenant_id FROM ${table} ORDER BY user_id, tenant_id`)
			assert.deepEqual(rows.map(row => [row.user_id, row.tenant_id]), [
				['direct-owner', 'globex'], ['direct-owner', null], ['runner-owner', 'globex'], ['runner-owner', null]
			])
		}
	} finally { tasks.destroy() }
})

test('scheduled cleanup removes expired receipts and preserves live submissions', async () => {
	const { pool, client } = await schemaWith()
	const now = Date.now()
	const live = now + 600_000
	const expired = now - 60_000
	await pool.query(
		`INSERT INTO demos_jobs_tasks_receipts (scope, svti_tasks_id, input, identity_version, tenant_id, user_id, created_at, dedup_expires_at)
		 VALUES ($1, gen_random_uuid(), '{}', 1, NULL, 'alice', $6, $7),
		        ($2, gen_random_uuid(), '{}', 1, 'acme', 'alice', $6, $7),
		        ($3, gen_random_uuid(), '{}', 1, 'acme', 'alice', $6, $8),
		        ($4, gen_random_uuid(), '{}', 1, 'acme', 'bob', $6, $7),
		        ($5, gen_random_uuid(), '{}', NULL, NULL, NULL, $6, $7)`,
		[
			JSON.stringify([null, 'simulate-work', 'k1']),
			JSON.stringify(['acme', 'simulate-work', 'k2']),
			JSON.stringify(['acme', 'simulate-work', 'k-expired']),
			JSON.stringify(['acme', 'other-task', 'k3']),
			'non-json-live',
			now - 120_000,
			live,
			expired
		]
	)
	const deleted = await purgeExpiredTaskReceipts(client)
	assert.equal(deleted, 1)
	const { rows } = await pool.query('SELECT scope FROM demos_jobs_tasks_receipts ORDER BY scope')
	assert.deepEqual(new Set(rows.map(r => r.scope)), new Set([
		JSON.stringify([null, 'simulate-work', 'k1']),
		JSON.stringify(['acme', 'simulate-work', 'k2']),
		JSON.stringify(['acme', 'other-task', 'k3']),
		'non-json-live'
	]))
})

function jobSubmission(index, { source = 'first-address', anonymous = false, tenantId = 'acme' } = {}) {
	const userId = `visitor-${index}`
	return {
		name: 'simulate-work', tenantId, userId, source, sessionId: anonymous ? null : `session-${index}`,
		idempotencyKey: `key-${index}`,
		input: { durationMs: 400, mode: 'succeed', owner: { tenantId, userId } }
	}
}

test('one full job source leaves a connection for a different source and a board write', async (t) => {
	const { pool, client } = await schemaWith()
	await pool.query(
		`INSERT INTO demos_jobs_receipt_admissions (scope, source_digest, visitor_digest, expires_at)
		 SELECT 'capacity-fixture-' || i, 'first-address', 'visitor-' || i, now() + interval '10 minutes'
		   FROM generate_series(1, 128) AS i`
	)
	const lock = await pool.connect()
	await lock.query('BEGIN')
	await lock.query("SELECT pg_advisory_xact_lock('demos_jobs_receipt_admissions'::regclass::oid::bigint)")
	const requests = Array.from({ length: 12 }, (_, i) => admitJobReceipt(client, jobSubmission(i)))
	const results = Promise.allSettled(requests)
	const peerStarted = performance.now()
	const peer = admitJobReceipt(client, jobSubmission(100, { source: 'other-address' }))
	let peerElapsed
	const peerOutcome = Promise.allSettled([peer]).then(outcome => { peerElapsed = performance.now() - peerStarted; return outcome })
	const queueBeforeBoard = pool.waitingCount
	const boardStarted = performance.now()
	const board = pool.query('INSERT INTO board (title, slug) VALUES ($1, $2) RETURNING board_id', ['Peer board', crypto.randomUUID()])
	let boardElapsed
	const boardOutcome = Promise.allSettled([board]).then(outcome => { boardElapsed = performance.now() - boardStarted; return outcome })
	let boardWhileLocked
	try {
		boardWhileLocked = await Promise.race([boardOutcome.then(() => true), delay(400, false)])
	} finally {
		await lock.query('ROLLBACK')
		lock.release()
	}
	const [admissions, [other], [written]] = await Promise.all([results, peerOutcome, boardOutcome])
	t.diagnostic(`pool queue before board write=${queueBeforeBoard}, board completed under the lock=${boardWhileLocked}, board write=${Math.round(boardElapsed)} ms, peer admission=${Math.round(peerElapsed)} ms`)
	assert.equal(queueBeforeBoard, 0)
	assert.equal(boardWhileLocked, true)
	assert.equal(written.status, 'fulfilled')
	assert.equal(other.status, 'fulfilled')
	assert.equal(other.value.status, 'admitted')
	assert.deepEqual(admissions.map(result => result.value?.status).sort(), [...Array(11).fill('busy'), 'source'].sort())
})

function anotherWorker(name) {
	const pool = new pg.Pool({ connectionString, options: `-c search_path=${name}` })
	pools.push(pool)
	return createPgClient({ pool })
}

test('job admission leaves half of each worker pool free across networks', async (t) => {
	const { name, client } = await schemaWith()
	const workers = [client, anotherWorker(name)]
	// Establish the five admission connections and one unrelated writer
	// on each worker before starting the one-second database lock window.
	// Opening new sockets while holding the ledger tests connection setup
	// time and can let the first waiter expire before the tenth arrives.
	await Promise.all(workers.map(async ({ pool }) => {
		const warmed = await Promise.allSettled(Array.from({ length: 6 }, () => pool.connect()))
		for (const result of warmed) if (result.status === 'fulfilled') result.value.release()
		for (const result of warmed) if (result.status === 'rejected') throw result.reason
	}))
	const gate = await admin.connect()
	await gate.query('BEGIN')
	await gate.query('SELECT pg_advisory_xact_lock($1::regclass::oid::bigint)', [`${name}.demos_jobs_receipt_admissions`])
	// Each source submits once on each worker while the shared ledger is locked.
	const started = performance.now()
	const requests = workers.map((worker, w) => Promise.allSettled(Array.from({ length: 10 }, (_, i) =>
		admitJobReceipt(worker, jobSubmission(w * 10 + i, { source: `address-${i}` })))))
	try {
		// pg schedules idle connection handoff on the next tick. Observe
		// the actual ledger waiters before inspecting either pool.
		let waiting
		do {
			const { rows } = await gate.query(
				`SELECT count(*)::int AS waiting FROM pg_locks
				 WHERE locktype = 'advisory' AND NOT granted AND objid = $1::regclass::oid`,
				[`${name}.demos_jobs_receipt_admissions`])
			waiting = rows[0].waiting
			if (waiting >= 10) break
			await delay(5)
		} while (performance.now() - started < 1_000)
		assert.equal(waiting, 10)
		for (const worker of workers) {
			assert.equal(worker.pool.waitingCount, 0)
			assert.equal(worker.pool.totalCount - worker.pool.idleCount, 5)
		}
		await Promise.all(workers.map(worker => worker.pool.query(
			'INSERT INTO board (title, slug) VALUES ($1, $2)', ['Still available', crypto.randomUUID()])))
	} finally {
		await gate.query('ROLLBACK')
		gate.release()
	}
	for (const results of await Promise.all(requests)) {
		// Surface a database failure with its own code and stack instead of
		// reducing it to an undefined status in the concurrency assertion.
		for (const result of results) if (result.status === 'rejected') throw result.reason
		assert.deepEqual(results.map(r => r.value?.status).sort(), [...Array(5).fill('admitted'), ...Array(5).fill('busy')])
	}
	t.diagnostic(`Two board writes and ten admissions completed in ${Math.round(performance.now() - started)} ms`)
	assert.equal((await admitJobReceipt(client, jobSubmission(100, { source: 'address-0' }))).status, 'admitted')
})

test('concurrent PostgreSQL admissions respect the source share and another source can enqueue and recover', async () => {
	const { name, pool, client } = await schemaWith()
	const tasks = createTaskRunner(client, {
		table: 'demos_jobs_tasks', autoMigrate: false, forgetIdentity: input => input.owner,
		recoveryInterval: 0, dispatchInterval: 0, cleanupInterval: 0
	})
	tasks.register('simulate-work', async () => ({ ok: true }))
	try {
		await pool.query(
			`INSERT INTO demos_jobs_receipt_admissions (scope, source_digest, visitor_digest, expires_at)
			 SELECT 'setup-' || i, 'first-address', 'visitor-' || i, now() + interval '10 minutes'
			   FROM generate_series(1, 127) AS i`
		)
		const results = await Promise.all([
			admitJobReceipt(client, jobSubmission(1)),
			admitJobReceipt(anotherWorker(name), jobSubmission(2, { anonymous: true, tenantId: 'globex' }))
		])
		assert.deepEqual(results.map(r => r.status).sort(), ['admitted', 'source'])
		assert.deepEqual(await admitJobReceipt(client, jobSubmission(3)), { status: 'source' })

		const other = jobSubmission(3, { source: 'other-address' })
		const admission = await admitJobReceipt(client, other)
		assert.equal(admission.status, 'admitted')
		if (admission.status !== 'admitted') assert.fail('Expected a database permit')
		const { taskId, dedupExpiresAt } = await tasks.enqueueOnce(other.name, {
			tenantId: other.tenantId, idempotencyKey: other.idempotencyKey, input: other.input,
			dedupTtlMs: RECEIPT_MS, requestId: admission.requestId
		})
		const { rows: [job] } = await pool.query('SELECT request_id FROM demos_jobs_tasks WHERE svti_tasks_id = $1', [taskId])
		assert.equal(job.request_id, null)
		assert.deepEqual(await admitJobReceipt(client, { ...other, source: 'first-address' }), {
			status: 'recorded', taskId, dedupExpiresAt
		})
		assert.deepEqual(await admitJobReceipt(client, {
			...other, input: { ...other.input, mode: 'fail-once' }
		}), { status: 'conflict' })
		assert.deepEqual(await admitJobReceipt(client, {
			...other, input: { mode: other.input.mode, durationMs: other.input.durationMs, owner: other.input.owner }
		}), { status: 'conflict' })
		const scope = JSON.stringify([other.tenantId, other.name, other.idempotencyKey])
		const { rows: [allowance] } = await pool.query('SELECT expires_at FROM demos_jobs_receipt_admissions WHERE scope = $1', [scope])
		assert.ok(Math.abs(allowance.expires_at.getTime() - dedupExpiresAt) < 1_000)
		await pool.query("UPDATE demos_jobs_receipt_admissions SET expires_at = now() - interval '1 second' WHERE scope = $1", [scope])
		await purgeExpiredJobAdmissions(client)
		assert.equal((await pool.query('SELECT 1 FROM demos_jobs_receipt_admissions WHERE scope = $1', [scope])).rowCount, 1)
	} finally { tasks.destroy() }
})

test('anonymous visitors share an allowance across connections and expired reservations release it', async () => {
	const { pool, client } = await schemaWith()
	for (let index = 0; index < 32; index++) {
		const request = jobSubmission(index, { anonymous: true, tenantId: index % 2 ? 'acme' : 'globex' })
		assert.equal((await admitJobReceipt(client, request)).status, 'admitted')
	}
	assert.deepEqual(await admitJobReceipt(client, jobSubmission(32, { anonymous: true })), { status: 'visitor' })
	assert.equal((await admitJobReceipt(client, jobSubmission(32))).status, 'admitted')
	await pool.query("UPDATE demos_jobs_receipt_admissions SET expires_at = now() - interval '1 second'")
	await purgeExpiredJobAdmissions(client)
	assert.equal((await admitJobReceipt(client, jobSubmission(33, { anonymous: true }))).status, 'admitted')
	assert.equal(Number((await pool.query('SELECT count(*) FROM demos_jobs_receipt_admissions')).rows[0].count), 1)
})

test('the fleet share counts outstanding admissions and receipts from the previous release', async () => {
	const { pool, client } = await schemaWith()
	await pool.query(
		`INSERT INTO demos_jobs_receipt_admissions (scope, source_digest, visitor_digest, expires_at)
		 SELECT 'setup-' || i, 'source-' || i, 'visitor-' || i, now() + interval '10 minutes'
		   FROM generate_series(1, 2047) AS i`
	)
	await pool.query(
		`INSERT INTO demos_jobs_tasks_receipts (scope, svti_tasks_id, input, created_at, dedup_expires_at)
		 VALUES ('previous-release', gen_random_uuid(), '{}', $1, $2)`,
		[Date.now(), Date.now() + RECEIPT_MS]
	)
	assert.deepEqual(await admitJobReceipt(client, jobSubmission(1)), { status: 'fleet' })
})

test('a stale producer cannot create either a task or a receipt after its permit expires', async () => {
	const { pool, client } = await schemaWith()
	const tasks = createTaskRunner(client, {
		table: 'demos_jobs_tasks', autoMigrate: false, forgetIdentity: input => input.owner,
		recoveryInterval: 0, dispatchInterval: 0, cleanupInterval: 0
	})
	tasks.register('simulate-work', async () => ({ ok: true }))
	try {
		const item = jobSubmission(1)
		const first = await admitJobReceipt(client, item)
		assert.equal(first.status, 'admitted')
		if (first.status !== 'admitted') assert.fail('Expected a database permit')
		await pool.query(`UPDATE demos_jobs_receipt_admissions
			SET expires_at = now() - interval '1 second', permit_expires_at = now() - interval '1 second'`)
		await purgeExpiredJobAdmissions(client)
		const second = await admitJobReceipt(client, item)
		assert.equal(second.status, 'admitted')
		if (second.status !== 'admitted') assert.fail('Expected a fresh database permit')
		assert.notEqual(second.requestId, first.requestId)
		const query = { tenantId: item.tenantId, idempotencyKey: item.idempotencyKey, input: item.input, dedupTtlMs: RECEIPT_MS }
		await assert.rejects(tasks.enqueueOnce(item.name, { ...query, requestId: first.requestId }), {
			constraint: RECEIPT_PERMIT_REJECTION
		})
		assert.equal(await tasks.lookupEnqueueReceipt(item.name, query), null)
		assert.equal(Number((await pool.query('SELECT count(*) FROM demos_jobs_tasks')).rows[0].count), 0)
		const recorded = await tasks.enqueueOnce(item.name, { ...query, requestId: second.requestId })
		assert.deepEqual(await tasks.lookupEnqueueReceipt(item.name, query), recorded)
		assert.equal(await purgeTaskIdentityDirect(client, item.tenantId, item.userId), 2)
		await assert.rejects(tasks.enqueueOnce(item.name, { ...query, requestId: second.requestId }), {
			constraint: RECEIPT_PERMIT_REJECTION
		})
		assert.equal(await tasks.lookupEnqueueReceipt(item.name, query), null)
	} finally { tasks.destroy() }
})

test('admission cleanup waits for a concurrent ledger operation', async () => {
	const { pool, client } = await schemaWith()
	const gate = await pool.connect()
	let pending
	try {
		await gate.query('BEGIN')
		await gate.query("SELECT pg_advisory_xact_lock('demos_jobs_receipt_admissions'::regclass::oid::bigint)")
		pending = purgeExpiredJobAdmissions(client)
		pending.catch(() => {})
		const end = performance.now() + 500
		let waiting = false
		while (!waiting && performance.now() < end) {
			const { rows: [lock] } = await pool.query(
				`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory'
				  AND objid = 'demos_jobs_receipt_admissions'::regclass::oid AND NOT granted) AS waiting`
			)
			waiting = lock.waiting
			if (!waiting) await delay(10)
		}
		assert.ok(waiting, 'cleanup must acquire the shared ledger lock')
	} finally {
		await gate.query('ROLLBACK')
		gate.release()
		await pending
	}
})
