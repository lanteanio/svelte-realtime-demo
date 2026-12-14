import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import {
	browserUseOptions,
	isLoopbackHttpsURL,
	needsLoopbackTls,
	parseE2EBrowser
} from '../../scripts/e2e-browser.mjs'
import { startLoopbackTlsProxy } from '../../scripts/e2e-loopback-tls.mjs'

test('parseE2EBrowser defaults to chromium and accepts chromium, firefox, webkit, msedge', () => {
	assert.equal(parseE2EBrowser({}), 'chromium')
	assert.equal(parseE2EBrowser({ E2E_BROWSER: '' }), 'chromium')
	assert.equal(parseE2EBrowser({ E2E_BROWSER: 'chromium' }), 'chromium')
	assert.equal(parseE2EBrowser({ E2E_BROWSER: 'FIREFOX' }), 'firefox')
	assert.equal(parseE2EBrowser({ E2E_BROWSER: ' webkit ' }), 'webkit')
	assert.equal(parseE2EBrowser({ E2E_BROWSER: 'msedge' }), 'msedge')
	assert.throws(() => parseE2EBrowser({ E2E_BROWSER: 'safari' }), /Unsupported E2E_BROWSER/)
})

test('browserUseOptions maps Edge to channel, mutes Firefox, and scopes ignoreHTTPSErrors to loopback WebKit', () => {
	assert.deepEqual(browserUseOptions('chromium'), { browserName: 'chromium' })
	assert.deepEqual(browserUseOptions('msedge'), { browserName: 'chromium', channel: 'msedge' })
	assert.deepEqual(browserUseOptions('firefox'), {
		browserName: 'firefox',
		launchOptions: { firefoxUserPrefs: { 'media.volume_scale': '0.0' } }
	})
	assert.deepEqual(browserUseOptions('webkit'), { browserName: 'webkit' })
	assert.deepEqual(browserUseOptions('webkit', { loopbackHttps: true }), {
		browserName: 'webkit',
		ignoreHTTPSErrors: true
	})
	assert.equal(isLoopbackHttpsURL('https://127.0.0.1:4443'), true)
	assert.equal(isLoopbackHttpsURL('https://localhost:4443'), true)
	assert.equal(isLoopbackHttpsURL('http://127.0.0.1:4443'), false)
	assert.equal(isLoopbackHttpsURL('https://svelte-realtime-demo.lantean.io'), false)
	assert.equal(needsLoopbackTls('webkit', 'main'), true)
	assert.equal(needsLoopbackTls('webkit', 'isolated'), true)
	assert.equal(needsLoopbackTls('webkit', 'cluster'), false)
	assert.equal(needsLoopbackTls('firefox', 'main'), false)
})

test('startLoopbackTlsProxy forwards HTTP cookies and WebSocket frames under strict CA verification', async () => {
	const backend = http.createServer((req, res) => {
		res.setHeader('set-cookie', ['identity=abc123; HttpOnly; Path=/; Secure; SameSite=Lax'])
		res.writeHead(200, { 'content-type': 'application/json' })
		res.end(JSON.stringify({ url: req.url, proto: req.headers['x-forwarded-proto'] }))
	})
	const wss = new WebSocketServer({ server: backend, path: '/ws' })
	wss.on('connection', (ws) => {
		ws.on('message', (msg) => ws.send(`echo:${msg.toString()}`))
	})

	await new Promise((resolve) => backend.listen(0, '127.0.0.1', () => resolve(undefined)))
	const backendPort = /** @type {import('node:net').AddressInfo} */ (backend.address()).port
	const proxy = await startLoopbackTlsProxy(backendPort)

	try {
		const response = await new Promise((resolve, reject) => {
			const req = https.get(`${proxy.origin}/probe`, { ca: proxy.cert }, (res) => {
				const chunks = []
				res.on('data', (chunk) => chunks.push(chunk))
				res.on('end', () => resolve({
					status: res.statusCode,
					cookies: res.headers['set-cookie'],
					body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
				}))
			})
			req.on('error', reject)
		})
		assert.equal(response.status, 200)
		assert.deepEqual(response.body, { url: '/probe', proto: 'https' })
		assert.ok(response.cookies?.some((c) => c.includes('Secure')))

		const wsReply = await new Promise((resolve, reject) => {
			const ws = new WebSocket(`wss://127.0.0.1:${proxy.port}/ws`, /** @type {any} */ ({ ca: proxy.cert }))
			ws.once('error', reject)
			ws.once('open', () => ws.send('hello'))
			ws.once('message', (data) => {
				ws.close()
				resolve(data.toString())
			})
		})
		assert.equal(wsReply, 'echo:hello')
	} finally {
		await proxy.close()
		wss.close()
		await new Promise((resolve) => backend.close(() => resolve(undefined)))
	}
})

test('startLoopbackTlsProxy preserves immediate 403 upgrade rejections and removes its PEM file on close', async () => {
	const seenForwardedProto = []
	const backend = http.createServer((_req, res) => {
		res.writeHead(200)
		res.end('ok')
	})
	backend.on('upgrade', (req, socket) => {
		seenForwardedProto.push(req.headers['x-forwarded-proto'])
		socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
	})
	await new Promise((resolve) => backend.listen(0, '127.0.0.1', () => resolve(undefined)))
	const backendPort = /** @type {import('node:net').AddressInfo} */ (backend.address()).port
	const certPath = join(tmpdir(), `srd-loopback-tls-test-${process.pid}-${Date.now()}.pem`)
	const proxy = await startLoopbackTlsProxy(backendPort, certPath)
	assert.equal(existsSync(certPath), true)

	try {
		const statusCode = await new Promise((resolve, reject) => {
			const ws = new WebSocket(`wss://127.0.0.1:${proxy.port}/ws`, /** @type {any} */ ({
				ca: proxy.cert,
				headers: { 'X-Forwarded-Proto': 'http' }
			}))
			ws.once('unexpected-response', (_req, res) => resolve(res.statusCode))
			ws.once('open', () => reject(new Error('expected 403 rejection, got open')))
			ws.once('error', (err) => reject(err))
		})
		assert.equal(statusCode, 403)
		assert.deepEqual(seenForwardedProto, ['https'])
	} finally {
		await proxy.close()
		await new Promise((resolve) => backend.close(() => resolve(undefined)))
	}
	assert.equal(existsSync(certPath), false)
})
