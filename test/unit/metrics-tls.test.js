import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

test('metrics scraping verifies TLS before sending credentials and accepts explicit trust', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'metrics-tls-'))
	const openssl = process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/openssl.exe' : 'openssl'
	const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
	const key = join(directory, 'key.pem')
	const cert = join(directory, 'cert.pem')
	const created = spawnSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
		'-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,DNS:demo.example.test,IP:127.0.0.1'], { encoding: 'utf8' })
	assert.equal(created.status, 0, created.stderr)
	const requests = []
	let redirect = false
	const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => {
		requests.push(request.headers['x-scrape-token'])
		if (redirect && request.url === '/metrics') {
			response.writeHead(302, { Location: '/different-path' })
			response.end()
			return
		}
		response.end('sample_metric 1\n')
	})
	try {
		await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)))
		const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
		const helper = fileURLToPath(new URL('../../scripts/scrape-metrics.sh', import.meta.url)).replaceAll('\\', '/')
		let url = `https://127.0.0.1:${port}/metrics`
		const token = 'synthetic-scrape-token'
		async function scrape({ trust, timeout = '5', command = 'source "$1"; scrape_metrics "$2" "$3"' }) {
			const env = { ...process.env }
			delete env.CURL_CA_BUNDLE
			delete env.SSL_CERT_FILE
			delete env.SSL_CERT_DIR
			delete env.METRICS_CA_BUNDLE
			delete env.METRICS_SCRAPE_TIMEOUT
			env.NO_PROXY = '127.0.0.1'
			if (timeout !== null) env.METRICS_SCRAPE_TIMEOUT = timeout
			if (trust) env.METRICS_CA_BUNDLE = cert.replaceAll('\\', '/')
			return new Promise((resolve, reject) => {
				const child = spawn(bash, ['-c', command, 'scrape', helper, url, token], { env })
				let output = '', error = ''
				child.stdout.on('data', data => { output += data })
				child.stderr.on('data', data => { error += data })
				child.once('error', reject)
				child.once('close', code => resolve({ code, output, error }))
			})
		}
		const refused = await scrape({ trust: false })
		assert.notEqual(refused.code, 0)
		assert.match(refused.error, /metrics scrape failed/)
		assert.doesNotMatch(refused.error, /curl: \(28\)|timed out|timeout/i)
		assert.match(
			refused.error,
			/^curl: \((60|35|51|77|83)\)|^curl: .*(certificate|self[- ]signed|local issuer|verify failed|untrusted|SEC_E_UNTRUSTED_ROOT)/im
		)
		assert.ok(!refused.error.includes(token))
		assert.deepEqual(requests, [])
		const defaultCheck = await scrape({
			trust: true,
			timeout: null,
			command: 'curl() { printf "%s\\n" "$@"; }; source "$1"; scrape_metrics "$2" "$3"'
		})
		assert.equal(defaultCheck.code, 0, defaultCheck.error)
		const defaultArgs = defaultCheck.output.trim().split(/\r?\n/)
		assert.equal(defaultArgs[defaultArgs.indexOf('--max-time') + 1], '1')
		assert.deepEqual(requests, [])
		const badTimeouts = ['', '0', '01', '-1', '1.5', ' 1', '1 ', '1\n2', '61', '9999999', 'abc', '1 --insecure']
		for (const badTimeout of badTimeouts) {
			const rejected = await scrape({
				trust: true,
				timeout: badTimeout,
				command: 'curl() { echo unexpected-curl >&2; return 99; }; source "$1"; scrape_metrics "$2" "$3"'
			})
			assert.equal(rejected.code, 2, `expected exit 2 for timeout=${JSON.stringify(badTimeout)}: ${rejected.error}`)
			assert.equal(rejected.output, '')
			assert.equal(rejected.error.trim(), 'observe: METRICS_SCRAPE_TIMEOUT must be an integer from 1 to 60')
			assert.ok(!rejected.error.includes(token))
			assert.deepEqual(requests, [])
		}
		const trusted = await scrape({ trust: true })
		assert.equal(trusted.code, 0, trusted.error)
		assert.equal(trusted.output, 'sample_metric 1\n')
		assert.deepEqual(requests, [token])

		// The observer connects to loopback with the deployed name for TLS.
		// No DNS or proxy is needed for either hostname.
		url = `https://wrong.example.test:${port}/metrics`
		const mismatch = await scrape({ trust: true })
		assert.notEqual(mismatch.code, 0)
		assert.deepEqual(requests, [token])
		url = `https://demo.example.test:${port}/metrics`
		const local = await scrape({ trust: true })
		assert.equal(local.code, 0, local.error)
		assert.equal(local.output, 'sample_metric 1\n')
		redirect = true
		await scrape({ trust: true })
		assert.deepEqual(requests, [token, token, token])
	} finally {
		await new Promise(resolve => server.close(resolve))
		await rm(directory, { recursive: true, force: true })
	}
})
