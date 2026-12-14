import { expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { startLoopbackTlsProxy } from '../../scripts/e2e-loopback-tls.mjs'

// Launch an extra worker only for tests that need a different process setting.
// Keep the main app on its normal production settings throughout the suite.
export async function localWorker({ fastRenewal = false, limitedRedis, tls = false, env = {} } = {}) {
	if (process.env.LOCAL_E2E !== '1' || !process.env.LOCAL_E2E_BUILD) throw new Error('Local build required')
	const host = '127.0.0.1'
	const probe = createServer().listen(0, host)
	await once(probe, 'listening')
	const { port } = probe.address()
	probe.close()
	await once(probe, 'close')
	const plainOrigin = 'http://' + host + ':' + port
	const tlsProxy = tls ? await startLoopbackTlsProxy(port) : null
	const origin = tlsProxy ? tlsProxy.origin : plainOrigin
	const entry = process.env.LOCAL_E2E_BUILD + '/index.js'
	const command = limitedRedis
		? ['sh', '-c', 'ulimit -n 128 && exec "$@"', 'sh', process.execPath, entry]
		: [process.execPath, entry]
	const child = spawn(command[0], command.slice(1), {
		stdio: 'inherit',
		env: {
			...process.env, REDIS_URL: limitedRedis ?? process.env.REDIS_URL,
			...env,
			HOST: host, PORT: String(port), ORIGIN: origin,
			CLUSTER_WORKERS: '', NODE_ENV: 'production',
			SRD_LOCAL_E2E_SESSION_RENEWAL: fastRenewal ? '1' : '0'
		}
	})
	const closed = new Promise(resolve => child.once('close', resolve))
	let spawnError
	child.once('error', error => { spawnError = error })
	async function stop() {
		if (tlsProxy) await tlsProxy.close().catch(() => {})
		if (child.exitCode === null && !child.signalCode) child.kill()
		const force = setTimeout(() => child.kill('SIGKILL'), 5000)
		try { await closed } finally { clearTimeout(force) }
	}
	try {
		await expect.poll(async () => {
			if (spawnError) throw spawnError
			if (child.exitCode !== null || child.signalCode) throw new Error('Local worker stopped during startup')
			return fetch(plainOrigin, { signal: AbortSignal.timeout(1500) }).then(r => r.ok, () => false)
		}, { timeout: 30_000 }).toBe(true)
		return { origin, stop, pid: child.pid, isAlive: () => child.exitCode === null && !child.signalCode }
	} catch (error) {
		await stop()
		throw error
	}
}
