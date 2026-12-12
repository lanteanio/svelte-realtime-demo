import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
const smokeScript = fileURLToPath(new URL('../../scripts/deployment-smoke.mjs', import.meta.url))

test('legacy rollback waits for startup and skips only readiness', async () => {
	const server = http.createServer((request, response) => {
		if (request.url === '/') {
			response.writeHead(200).end('ok')
			return
		}
		response.writeHead(404).end('missing')
	})
	server.on('upgrade', (request, socket) => {
		assert.equal(request.url, '/ws')
		const accept = createHash('sha1')
			.update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
			.digest('base64')
		socket.end([
			'HTTP/1.1 101 Switching Protocols',
			'Upgrade: websocket',
			'Connection: Upgrade',
			`Sec-WebSocket-Accept: ${accept}`,
			'',
			''
		].join('\r\n'))
	})

	await new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen({ port: 0, host: '127.0.0.1' }, () => resolve())
	})

	try {
		const address = server.address()
		assert.ok(address && typeof address !== 'string')
		const url = `http://127.0.0.1:${address.port}`

		await assert.rejects(
			execFileAsync(process.execPath, [smokeScript, url]),
			(error) => {
				const stderr = error && typeof error === 'object' && 'stderr' in error
					? error.stderr
					: undefined
				return typeof stderr === 'string' && stderr.includes('/healthz returned 404')
			}
		)

		// Reopen only after the actual script observed a refused connection.
		await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
		const smoke = execFileAsync(process.execPath, [smokeScript, url, '--skip-readiness'])
		smoke.child.stderr.once('data', () => server.listen(address.port, '127.0.0.1'))
		const result = await smoke
		assert.match(result.stdout, /Legacy rollback smoke passed/)
	} finally {
		await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
	}
})

async function rollbackArgs(server) {
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const address = server.address()
	assert.ok(address && typeof address !== 'string')
	return [smokeScript, `http://127.0.0.1:${address.port}`, '--skip-readiness']
}

test('rollback fails on a refused connection that outlasts the deadline', async () => {
	const server = http.createServer()
	const args = await rollbackArgs(server)
	await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
	await assert.rejects(execFileAsync(process.execPath, args, {
		env: { ...process.env, DEPLOY_SMOKE_TIMEOUT_MS: '500' }, timeout: 5000
	}), /TimeoutError/)
})

test('rollback rejects failed page and upgrade statuses without retrying', async () => {
	let pages = 0
	let upgrades = 0
	const server = http.createServer((request, response) => {
		response.writeHead(++pages === 1 ? 503 : 200).end()
	})
	server.on('upgrade', (request, socket) => {
		upgrades++
		socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
	})
	const args = await rollbackArgs(server)
	try {
		await assert.rejects(execFileAsync(process.execPath, args), /\/ returned 503/)
		await assert.rejects(execFileAsync(process.execPath, args), /WebSocket upgrade returned: HTTP\/1.1 503/)
		assert.equal(pages, 2)
		assert.equal(upgrades, 1)
	} finally {
		await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
	}
})

test('the WebSocket upgrade gets only the time left after the page', async () => {
	const server = http.createServer((request, response) => {
		setTimeout(() => response.writeHead(200).end(), 650)
	})
	server.on('upgrade', (request, socket) => {
		setTimeout(() => socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'), 650)
	})
	const args = await rollbackArgs(server)
	try {
		await assert.rejects(execFileAsync(process.execPath, args, {
			env: { ...process.env, DEPLOY_SMOKE_TIMEOUT_MS: '1000' }, timeout: 5000
		}), /TimeoutError/)
	} finally {
		await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
	}
})

test('the handshake carries an Origin matching its target, so an origin-pinned deployment admits it', async () => {
	let observedOrigin
	const server = http.createServer((request, response) => {
		if (request.url === '/') {
			response.writeHead(200).end('ok')
			return
		}
		response.writeHead(404).end('missing')
	})
	// Mirrors a deployment that has declared its origin: a handshake arriving
	// without a matching Origin is refused, exactly as the WebSocket layer
	// refuses one. A probe that sends no Origin fails here rather than in a
	// rollout.
	server.on('upgrade', (request, socket) => {
		observedOrigin = request.headers.origin ?? null
		// address() is an AddressInfo for a TCP listener and a string for a Unix
		// socket, and only the former carries a port. This server is always TCP,
		// so the string case cannot arise - but narrowing to null and refusing is
		// the safe reading of it either way, since the alternative is comparing
		// against the literal "undefined".
		const address = server.address()
		const expected = typeof address === 'object' && address !== null
			? `http://127.0.0.1:${address.port}`
			: null
		if (expected === null || request.headers.origin !== expected) {
			socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
			return
		}
		const accept = createHash('sha1')
			.update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
			.digest('base64')
		socket.end([
			'HTTP/1.1 101 Switching Protocols',
			'Upgrade: websocket',
			'Connection: Upgrade',
			`Sec-WebSocket-Accept: ${accept}`,
			'',
			''
		].join('\r\n'))
	})

	await new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen({ port: 0, host: '127.0.0.1' }, () => resolve())
	})

	try {
		const address = server.address()
		assert.ok(address && typeof address !== 'string')
		const url = `http://127.0.0.1:${address.port}`

		const result = await execFileAsync(process.execPath, [smokeScript, url, '--skip-readiness'])
		assert.match(result.stdout, /Legacy rollback smoke passed/)
		assert.equal(observedOrigin, url)
	} finally {
		await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
	}
})
