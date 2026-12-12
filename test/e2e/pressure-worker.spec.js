import { test, expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { redisImage } from '../../scripts/test-images.mjs'
import { localWorker } from './local-worker.js'
import { frameEvents } from './wire-frames.js'

async function readSamples(page, origin) {
	const samples = []
	page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
		let frame
		try { frame = JSON.parse(String(payload)) } catch { return }
		for (const event of frameEvents(frame)) {
			if (event.topic === 'demos:pressure:tick' && event.event === 'set') samples.push(event.data)
		}
	}))
	await page.goto(origin + '/demos/pressure')
	await expect.poll(() => samples.at(-1)?.sampleStatus, { timeout: 20_000 }).toBe('fresh')
	return samples
}

test('the production worker keeps serving pressure readings across descriptor exhaustion', async ({ browser, page, baseURL }) => {
	test.skip(process.platform !== 'linux' || !process.env.LOCAL_E2E_BUILD, 'uses Linux descriptor limits on the local production build')
	test.setTimeout(90_000)
	const control = await readSamples(page, baseURL)
	// Each leader publishes to every replica in its cluster. Give the
	// constrained worker its own election and pub/sub bus.
	const name = 'srd-test-redis-' + process.pid + '-' + Date.now()
	const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
	docker('run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::6379', redisImage)
	let worker, reader
	const sockets = []
	try {
		const address = docker('port', name, '6379/tcp')
		worker = await localWorker({ limitedRedis: 'redis://' + address })
		reader = await browser.newPage()
		const samples = await readSamples(reader, worker.origin)
		const before = samples.at(-1)
		expect(control.at(-1).instanceId).not.toBe(before.instanceId)
		const port = Number(new URL(worker.origin).port)
		for (let i = 0; i < 128; i++) {
			const socket = createConnection({ host: '127.0.0.1', port })
			socket.on('error', () => socket.destroy())
			sockets.push(socket)
		}
		await expect.poll(async () => (await readdir('/proc/' + worker.pid + '/fd')).length).toBe(128)
		const start = control.length
		const full = samples.length
		await expect(reader.getByTestId('sample-status')).toContainText(/last successful reading|unavailable/)
		// Span multiple ticks of the adapter's own one-second sampler.
		await expect.poll(() => samples.slice(full).filter(s => ['stale', 'unavailable'].includes(s.sampleStatus)).length).toBeGreaterThanOrEqual(4)
		expect(control.length).toBeGreaterThan(start)
		expect(control.every(s => s.sampleStatus === 'fresh')).toBe(true)
		const last = samples.at(-1)
		expect(['stale', 'unavailable']).toContain(last.sampleStatus)
		for (const socket of sockets) socket.destroy()
		await expect.poll(() => samples.at(-1).sampleStatus).toBe('fresh')
		expect(samples.at(-1).instanceId).toBe(before.instanceId)
		expect(samples.at(-1).ts).toBeGreaterThan(last.ts ?? before.ts)
		await expect(reader.getByTestId('sample-status')).toHaveCount(0)
		await expect(reader.getByTestId('heap-pct')).toBeVisible()
	} finally {
		for (const socket of sockets) socket.destroy()
		try { await Promise.all([reader?.close(), worker?.stop()]) } finally { docker('rm', '-f', name) }
	}
})
