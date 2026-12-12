import { expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'

// Launch an extra worker only for tests that need a different process setting.
// Keep the main app on its normal production settings throughout the suite.
export async function localWorker({ fastRenewal = false } = {}) {
	if (process.env.LOCAL_E2E !== '1' || !process.env.LOCAL_E2E_BUILD) throw new Error('Local build required')
	const host = '127.0.0.1'
	const probe = createServer().listen(0, host)
	await once(probe, 'listening')
	const { port } = probe.address()
	probe.close()
	await once(probe, 'close')
	const origin = 'http://' + host + ':' + port
	const entry = process.env.LOCAL_E2E_BUILD + '/index.js'
	const child = spawn(process.execPath, [entry], {
		stdio: 'inherit',
		env: {
			...process.env, HOST: host, PORT: String(port), ORIGIN: origin,
			CLUSTER_WORKERS: '', NODE_ENV: 'production',
			SRD_LOCAL_E2E_SESSION_RENEWAL: fastRenewal ? '1' : '0'
		}
	})
	const closed = once(child, 'close')
	async function stop() {
		if (child.exitCode === null && !child.signalCode) child.kill()
		await closed
	}
	try {
		await expect.poll(async () => {
			if (child.exitCode !== null || child.signalCode) throw new Error('Local worker stopped during startup')
			return fetch(origin, { signal: AbortSignal.timeout(1500) }).then(r => r.ok, () => false)
		}, { timeout: 30_000 }).toBe(true)
		return { origin, stop }
	} catch (error) {
		await stop()
		throw error
	}
}
