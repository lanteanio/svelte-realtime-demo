import http from 'node:http'
import https from 'node:https'
import { readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const port = Number.parseInt(process.env.PORT ?? '443', 10)
const origin = new URL(process.env.ORIGIN ?? `https://127.0.0.1:${port}`)
const socketPath = process.env.LOCAL_HEALTH_SOCKET

function probeSocket(target) {
	return new Promise((resolve) => {
		const request = http.request({ socketPath: target, path: '/readyz', method: 'GET', timeout: 3_000 })
		request.once('response', (response) => {
			response.resume()
			resolve({ ok: response.statusCode === 200, statusCode: response.statusCode, target })
		})
		request.once('timeout', () => request.destroy(new Error('health probe timed out')))
		request.once('error', (error) => {
			resolve({ ok: false, error, target })
		})
		request.end()
	})
}

function probeHttps() {
	return new Promise((resolve) => {
		const request = https.request({
			host: '127.0.0.1',
			port,
			path: '/readyz',
			method: 'GET',
			headers: { host: origin.host },
			rejectUnauthorized: false,
			timeout: 3_000
		})
		request.once('response', (response) => {
			response.resume()
			resolve({ ok: response.statusCode === 200, statusCode: response.statusCode, target: origin.href })
		})
		request.once('timeout', () => request.destroy(new Error('health probe timed out')))
		request.once('error', (error) => {
			resolve({ ok: false, error, target: origin.href })
		})
		request.end()
	})
}

// Prefer container-local Unix sockets. In single-process mode the main thread
// binds `socketPath`; in worker-thread cluster mode each worker binds
// `<socketPath>.w<threadId>` so workers never clobber each other.
async function main() {
	if (!socketPath) {
		const result = await probeHttps()
		if (!result.ok) {
			if (result.error) console.error(`[healthcheck] ${result.error.message}`)
			process.exitCode = 1
		}
		return
	}

	// A stale base socket can outlive a restart into worker mode. During a
	// transition both the main listener and workers may still be serving.
	const dir = dirname(socketPath)
	const base = basename(socketPath)
	const prefix = base + '.w'
	let files
	try {
		files = readdirSync(dir)
	} catch (error) {
		console.error(`[healthcheck] ${error.message}`)
		process.exitCode = 1
		return
	}
	const targets = files
		.filter(name => name === base || (name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length))))
		.map(name => join(dir, name))

	if (targets.length === 0) {
		console.error(`[healthcheck] no health socket found at ${socketPath}`)
		process.exitCode = 1
		return
	}

	const results = await Promise.all(targets.map(probeSocket))
	const liveResults = results.filter((r) => !(r.error && (r.error.code === 'ENOENT' || r.error.code === 'ECONNREFUSED')))
	if (liveResults.length === 0 || liveResults.some((r) => !r.ok)) {
		for (const r of results) {
			if (!r.ok && r.error) console.error(`[healthcheck] ${r.target}: ${r.error.message}`)
		}
		process.exitCode = 1
	}
}

await main()
