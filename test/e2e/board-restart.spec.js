import { expect, test } from '@playwright/test'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { startLoopbackTlsProxy } from '../../scripts/e2e-loopback-tls.mjs'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { boardNotes, createFreshBoard, createNoteAt, editNote, expectOnline, moveBoardCursor, openBoard, overlayHasInk } from './board-helpers.js'
import { isAppWebSocket } from './helpers.js'

async function localReplica(baseURL) {
	const origin = assertSafeE2ETarget(baseURL, { ALLOW_REMOTE_E2E: '0' })
	const suffix = /^srd-test-redis-([0-9]+-[0-9]+)$/.exec(process.env.TEST_REDIS_CONTAINER ?? '')?.[1]
	if (process.env.LOCAL_E2E !== '1' || (origin.protocol !== 'http:' && origin.protocol !== 'https:') ||
		!suffix || process.env.TEST_POSTGRES_CONTAINER !== 'srd-test-postgres-' + suffix) {
		throw new Error('Run the board restart test through the local E2E provisioner')
	}
	for (const [value, protocol] of [[process.env.DATABASE_URL, 'postgres:'], [process.env.REDIS_URL, 'redis:']]) {
		const url = new URL(value ?? '')
		if (url.protocol !== protocol || url.hostname !== '127.0.0.1') throw new Error('Expected provisioned loopback stores')
	}
	const listener = createServer()
	listener.listen(0, '127.0.0.1')
	await once(listener, 'listening')
	const address = listener.address()
	if (!address || typeof address === 'string') throw new Error('Could not allocate loopback port')
	const { port } = address
	const closed = once(listener, 'close')
	listener.close()
	await closed
	const plainOrigin = 'http://127.0.0.1:' + port
	const tlsProxy = origin.protocol === 'https:' ? await startLoopbackTlsProxy(port) : null
	const replicaOrigin = tlsProxy ? tlsProxy.origin : plainOrigin
	const entry = 'build-runs/srd-build-' + suffix + '/index.js'
	/** @type {import('node:child_process').ChildProcess | undefined} */
	let child
	/** @type {Promise<void> | undefined} */
	let exited
	async function stop() {
		if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
		const owned = child
		const deadline = setTimeout(() => owned.kill('SIGKILL'), 5000)
		try {
			owned.kill('SIGTERM')
			await exited
		} finally {
			clearTimeout(deadline)
		}
	}
	async function close() {
		await stop()
		if (tlsProxy) await tlsProxy.close()
	}
	return {
		origin: replicaOrigin,
		tls: Boolean(tlsProxy),
		async start() {
			if (child && child.exitCode === null && child.signalCode === null) {
				throw new Error('Local board replica is already running')
			}
			// Only this child handle is ever signalled. The harness and the
			// surviving peer keep their original servers, databases and ports.
			child = fork(new URL('./board-restart-worker.mjs', import.meta.url), [entry], {
				execArgv: [],
				env: {
					...process.env,
					HOST: '127.0.0.1',
					PORT: String(port),
					ORIGIN: replicaOrigin,
					NODE_ENV: 'production',
					CLUSTER_WORKERS: '',
					SHUTDOWN_DELAY_MS: '0',
					SHUTDOWN_TIMEOUT: '5',
					SSL_CERT: '',
					SSL_KEY: ''
				}
			})
			let loaded = false
			let stopped = false
			child.once('message', (message) => { loaded = message === 'board-worker-loaded' })
			// A spawn error can end the child without an exit event.
			exited = once(child, 'exit').then(() => { stopped = true }, () => { stopped = true })
			try {
				await expect.poll(async () => {
					if (stopped) throw new Error('Local board replica exited before readiness')
					if (!loaded) return false
					try {
						const response = await fetch(plainOrigin + '/healthz', { signal: AbortSignal.timeout(2000) })
						return response.ok && (await response.json()).status === 'ok'
					} catch {
						return false
					}
				}, { timeout: 30_000 }).toBe(true)
			} catch (err) {
				await stop()
				throw err
			}
		},
		stop,
		close
	}
}

test('a board reconnects to a restarted server and catches edits made on the surviving replica', async ({ browser, page: a, baseURL }, testInfo) => {
	test.skip(process.env.LOCAL_E2E !== '1', 'requires provisioned local production build and isolated stores')
	test.setTimeout(150_000)
	const replica = await localReplica(baseURL)
	const peer = await browser.newContext({
		baseURL: replica.origin,
		...(replica.tls ? { ignoreHTTPSErrors: true } : {})
	})
	try {
		await replica.start()
		const path = await createFreshBoard(a, 'Restart ' + Date.now())
		const b = await peer.newPage()
		let connections = 0
		let closures = 0
		b.on('websocket', (socket) => {
			if (!isAppWebSocket(socket) || new URL(socket.url()).host !== new URL(replica.origin).host) return
			connections++
			socket.once('close', () => closures++)
		})
		await openBoard(b, path)
		await Promise.all([expectOnline(a, 2), expectOnline(b, 2)])
		const note = await createNoteAt(a, 70, 90)
		await editNote(note, 'before restart')
		const peerNote = boardNotes(b).first()
		await expect(peerNote.locator('p')).toHaveText('before restart')
		const timeOrigin = await b.evaluate(() => performance.timeOrigin)
		const priorConnections = connections
		const priorClosures = closures
		const started = performance.now()
		await replica.stop()
		await expect.poll(() => closures).toBeGreaterThan(priorClosures)
		await editNote(note, 'edited while the other server was down')
		await expect(peerNote.locator('p')).toHaveText('before restart')
		await replica.start()
		await expect(peerNote.locator('p')).toHaveText('edited while the other server was down', { timeout: 45_000 })
		const recoveredMs = Math.round(performance.now() - started)
		expect(connections).toBeGreaterThan(priorConnections)
		expect(await b.evaluate(() => performance.timeOrigin)).toBe(timeOrigin)
		await Promise.all([expectOnline(a, 2), expectOnline(b, 2)])
		await editNote(peerNote, 'edited on the restarted server')
		await expect(note.locator('p')).toHaveText('edited on the restarted server')
		await expect.poll(() => overlayHasInk(a, 510, 210)).toBe(false)
		await moveBoardCursor(b, 510, 210)
		await expect.poll(() => overlayHasInk(a, 510, 210)).toBe(true)
		const report = JSON.stringify({ recoveredMs, socketsOpenedDuringRestart: connections - priorConnections, sameDocument: true })
		await testInfo.attach('board-restart.json', { body: report, contentType: 'application/json' })
	} finally {
		try { await peer.close() } finally { await replica.close() }
	}
})
