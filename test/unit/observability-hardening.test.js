import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isAuthorizedAdminBearer, isAuthorizedScrape } from '../../src/lib/server/scrape-auth.js'
import { redactClientIp, sanitizeLogValue, summarizeLogError } from '../../src/lib/server/log-sanitize.js'

test('isAuthorizedScrape enforces constant-time token comparison and fails closed in production', () => {
	const reqWith = (token) => new Request('https://demo.example.test/metrics', {
		headers: token === undefined ? {} : { 'x-scrape-token': token }
	})

	// Explicit token configured
	const envToken = { NODE_ENV: 'production', METRICS_SCRAPE_TOKEN: 'secret-token-123' }
	assert.equal(isAuthorizedScrape(reqWith('secret-token-123'), envToken), true)
	assert.equal(isAuthorizedScrape(reqWith('secret-token-124'), envToken), false)
	assert.equal(isAuthorizedScrape(reqWith('secret'), envToken), false)
	assert.equal(isAuthorizedScrape(reqWith(''), envToken), false)
	assert.equal(isAuthorizedScrape(reqWith(undefined), envToken), false)

	// Production with unset token fails closed unless explicitly opted in
	assert.equal(isAuthorizedScrape(reqWith(undefined), { NODE_ENV: 'production' }), false)
	assert.equal(isAuthorizedScrape(reqWith(''), { NODE_ENV: 'production', METRICS_SCRAPE_TOKEN: '' }), false)
	assert.equal(
		isAuthorizedScrape(reqWith(undefined), { NODE_ENV: 'production', METRICS_ALLOW_UNAUTHENTICATED: '1' }),
		true
	)

	// Non-production dev/test remains open when token is unset
	assert.equal(isAuthorizedScrape(reqWith(undefined), { NODE_ENV: 'development' }), true)
	assert.equal(isAuthorizedScrape(reqWith(undefined), {}), true)
})

test('isAuthorizedAdminBearer rejects empty or unset ADMIN_TOKEN and matches exact bearer token', () => {
	const reqAuth = (value) => new Request('https://demo.example.test/__realtime/introspect', {
		headers: value === undefined ? {} : { authorization: value }
	})

	// Critical regression guard: empty or whitespace-only ADMIN_TOKEN must never accept "Bearer "
	assert.equal(isAuthorizedAdminBearer(reqAuth('Bearer '), ''), false)
	assert.equal(isAuthorizedAdminBearer(reqAuth('Bearer    '), '   '), false)
	assert.equal(isAuthorizedAdminBearer(reqAuth('Bearer '), undefined), false)
	assert.equal(isAuthorizedAdminBearer(reqAuth(undefined), 'real-admin-secret'), false)
	assert.equal(isAuthorizedAdminBearer(reqAuth('Bearer wrong'), 'real-admin-secret'), false)
	assert.equal(isAuthorizedAdminBearer(reqAuth('real-admin-secret'), 'real-admin-secret'), false)
	assert.equal(isAuthorizedAdminBearer(reqAuth('Bearer real-admin-secret'), 'real-admin-secret'), true)
})

test('log-sanitize escapes forged spaces, key=value tokens, and control characters and redacts raw IPs', () => {
	const forged = 'evil.example host=good.example\r\n[admin] ok=true\x1b[31m'
	const safe = sanitizeLogValue(forged)
	assert.equal(safe.startsWith('"') && safe.endsWith('"'), true)
	assert.equal(/[\r\n\x00-\x1f\x7f]/.test(safe), false)
	assert.equal(sanitizeLogValue(null), '"(absent)"')
	assert.equal(sanitizeLogValue('x'.repeat(500), 20), JSON.stringify('x'.repeat(20) + '...'))

	const digestA = redactClientIp('203.0.113.42')
	const digestB = redactClientIp('203.0.113.42')
	const digestC = redactClientIp('198.51.100.7')
	assert.match(digestA, /^ip:[0-9a-f]{12}$/)
	assert.equal(digestA, digestB)
	assert.notEqual(digestA, digestC)
	assert.equal(digestA.includes('203.0.113.42'), false)
	assert.equal(redactClientIp(''), '(unknown)')
	assert.equal(redactClientIp(undefined), '(unknown)')

	const err = Object.assign(new Error('bad\nline\r\tmsg'), { code: 'E_TEST\n1' })
	const summary = summarizeLogError(err)
	assert.equal(summary.name, 'Error')
	assert.equal(summary.code, 'E_TEST 1')
	assert.equal(summary.message, 'bad line  msg')
})

test('resolveLocalHealthSocketPath isolates worker threads from clobbering the main socket', async () => {
	const { readFileSync } = await import('node:fs')
	const source = readFileSync(new URL('../../src/lib/server/local-health.js', import.meta.url), 'utf8')
	assert.match(source, /isMainThread/)
	assert.match(source, /threadId/)
	assert.match(source, /mainThread \? basePath : `\$\{basePath\}\.w\$\{workerThreadId\}`/)
	assert.match(source, /request\.url === '\/healthz'/)
	assert.match(source, /request\.url !== '\/readyz'/)
})
