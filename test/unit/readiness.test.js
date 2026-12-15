import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { evalModule } from '../helpers/gallery-module.js'

const REQUIRED = ['001_application_schema', '002_demo_jobs']

/** Evaluate the real src/lib/server/readiness.js with its dependencies replaced. */
async function load({ applied = REQUIRED.length, jobs, query = async () => ({ rows: [{ applied }] }) }) {
	const deps = {
		env: { DATABASE_URL: 'postgres://example.invalid/app', REDIS_URL: 'redis://example.invalid' },
		databasePool: { query },
		breaker: { isHealthy: true },
		redis: { redis: { ping: async () => 'PONG' } },
		boundedIntEnv: (_value, { fallback }) => fallback,
		REQUIRED_MIGRATIONS: REQUIRED,
		jobsStatus: () => jobs
	}
	return evalModule('../../src/lib/server/readiness.js', deps)
}

test('a drain that starts during a readiness probe wins over a successful query', async () => {
	const db = Promise.withResolvers()
	const ready = await load({ jobs: { status: 'ok' }, query: () => db.promise })
	const response = ready.checkReadiness()
	ready.markDraining()
	db.resolve({ rows: [{ applied: REQUIRED.length }] })
	assert.deepEqual(await response, { status: 'draining', checks: { drain: { status: 'draining' } } })
})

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

async function listener(mainThread = true, workerThreadId = 0) {
	const readiness = await load({ jobs: { status: 'ok', table: null } })
	const local = await evalModule('../../src/lib/server/local-health.js', {
		http, rm, isMainThread: mainThread, threadId: workerThreadId, ...readiness
	})
	return { ...local, ...readiness }
}

test('the main listener and workers own distinct socket paths', async () => {
	const main = await listener()
	const worker = await listener(false, 7)
	assert.equal(main.resolveLocalHealthSocketPath(''), null)
	assert.equal(main.resolveLocalHealthSocketPath('/tmp/demo'), '/tmp/demo')
	assert.equal(worker.resolveLocalHealthSocketPath('/tmp/demo'), '/tmp/demo.w7')
})

const unixOnly = { skip: process.platform === 'win32' && 'the container uses Unix domain sockets' }

test('the local listener stays live but stops accepting traffic during drain', unixOnly, async t => {
	const dir = await mkdtemp(join(tmpdir(), 'demo-health-'))
	const socketPath = join(dir, 'health')
	const local = await listener()
	const previous = process.env.LOCAL_HEALTH_SOCKET
	process.env.LOCAL_HEALTH_SOCKET = socketPath
	t.after(async () => {
		if (previous == null) delete process.env.LOCAL_HEALTH_SOCKET
		else process.env.LOCAL_HEALTH_SOCKET = previous
		await local.stopLocalHealthServer()
		await rm(dir, { recursive: true, force: true })
	})
	await local.startLocalHealthServer()
	async function request(path, method = 'GET') {
		const response = await new Promise((resolve, reject) =>
			http.get({ socketPath, path, method }, resolve).on('error', reject))
		let body = ''
		for await (const chunk of response) body += chunk
		return [response.statusCode, body && JSON.parse(body)]
	}
	assert.equal((await request('/readyz'))[0], 200)
	local.markDraining()
	assert.deepEqual(await request('/healthz'), [200, { status: 'ok' }])
	assert.deepEqual(await request('/healthz', 'HEAD'), [200, ''])
	assert.deepEqual(await request('/readyz', 'HEAD'), [503, ''])
	assert.deepEqual(await request('/readyz'), [503, { status: 'draining', checks: { drain: { status: 'draining' } } }])
	assert.equal((await request('/unknown'))[0], 404)
})

test('the container checks every live worker even when a base socket exists', unixOnly, async t => {
	const dir = await mkdtemp(join(tmpdir(), 'demo-workers-'))
	const socketPath = join(dir, 'health')
	const env = { ...process.env, LOCAL_HEALTH_SOCKET: socketPath }
	const run = promisify(execFile)
	const check = () => run(process.execPath, ['scripts/container-healthcheck.mjs'], { env, timeout: 10000 })
	const servers = []
	t.after(async () => {
		for (const server of servers) await new Promise(resolve => server.close(resolve))
		await rm(dir, { recursive: true, force: true })
	})
	async function listen(path) {
		let status = 200
		const server = http.createServer((req, res) => res.writeHead(req.url === '/readyz' ? status : 404).end())
		servers.push(server)
		await new Promise((resolve, reject) => {
			server.once('error', reject)
			server.listen(path, () => resolve())
		})
		return () => { status = 503 }
	}
	await assert.rejects(check(), { code: 1 })
	// Exiting without closing leaves a socket that refuses connections.
	await run(process.execPath, ['-e',
		"require('node:net').createServer().listen(process.env.LOCAL_HEALTH_SOCKET, () => process.exit())"], { env })
	assert.equal((await lstat(socketPath)).isSocket(), true)
	await assert.rejects(check(), { code: 1 })
	await listen(socketPath + '.w1')
	const drain = await listen(socketPath + '.w2')
	await check()
	await rm(socketPath)
	await listen(socketPath)
	await check()
	drain()
	await assert.rejects(check(), { code: 1 })
})
