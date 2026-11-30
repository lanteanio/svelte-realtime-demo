import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'

const REQUIRED = ['001_application_schema', '002_demo_jobs']

/** Evaluate the real src/lib/server/readiness.js with its dependencies replaced. */
async function load({ applied = REQUIRED.length, jobs }) {
	const deps = {
		env: { DATABASE_URL: 'postgres://example.invalid/app', REDIS_URL: 'redis://example.invalid' },
		databasePool: { query: async () => ({ rows: [{ applied }] }) },
		breaker: { isHealthy: true },
		redis: { redis: { ping: async () => 'PONG' } },
		boundedIntEnv: (_value, { fallback }) => fallback,
		REQUIRED_MIGRATIONS: REQUIRED,
		jobsStatus: () => jobs
	}
	let source = readFileSync(new URL('../../src/lib/server/readiness.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter(node => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = `readinessTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	try {
		return await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${source}`).toString('base64'))
	} finally { delete globalThis[key] }
}

test('a job table difference shows in the health detail and the process stays ready', async () => {
	const jobs = { status: 'schema-mismatch', table: 'demos_jobs_tasks' }
	const readiness = await (await load({ jobs })).checkReadiness()
	assert.equal(readiness.status, 'ok')
	assert.deepEqual(readiness.checks.jobs, jobs)
	assert.deepEqual([readiness.checks.postgres.status, readiness.checks.redis.status], ['ok', 'ok'])
})

test('missing migrations still make the process not ready while jobs report their own state', async () => {
	const readiness = await (await load({ applied: REQUIRED.length - 1, jobs: { status: 'ok', table: null } })).checkReadiness()
	assert.equal(readiness.status, 'not-ready')
	assert.equal(readiness.checks.postgres.status, 'schema-pending')
	assert.deepEqual(readiness.checks.jobs, { status: 'ok', table: null })
})
