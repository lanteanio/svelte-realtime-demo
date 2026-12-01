import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { createNewsPost } from '../../src/lib/server/news-webhook.js'
import { NEWS_LIMITS } from '../../src/lib/server/news-stories.js'

const acceptAll = () => true
const rejectAll = () => { throw new Error('invalid signature') }

/** @param {any} [options] */
function handler({ verify = acceptAll, take = async () => true, takeInvalid = async () => true, sourceKey = async () => 'src-a', handle = () => ({ status: 200 }), limit = 16 } = {}) {
	const post = createNewsPost({ verify, take, takeInvalid, sourceKey, handle, limit, maxInFlight: 16, observe() {} })
	return (request, address = '198.51.100.1') => post({ request, platform: {}, getClientAddress: () => address })
}

test('unsigned or invalid requests spend only the per-source invalid budget and never touch the publish budget', async () => {
	let publishBudgetCalls = 0
	let invalidCalls = 0
	const post = handler({
		verify: rejectAll,
		take: async () => { publishBudgetCalls++; return true },
		takeInvalid: async (source) => {
			assert.equal(source, 'src-a')
			invalidCalls++
			return invalidCalls <= 2
		},
		handle: () => assert.fail('handler invoked for invalid request'),
		limit: 128
	})
	const makeReq = () => new Request('http://local.invalid/', { method: 'POST', body: '{"headline":"hi"}' })
	assert.equal((await post(makeReq())).status, 400)
	assert.equal((await post(makeReq())).status, 400)
	const throttled = await post(makeReq())
	assert.equal(throttled.status, 429)
	assert.equal(throttled.headers.get('retry-after'), '60')
	assert.equal(publishBudgetCalls, 0)

	// Async rejecting verify is awaited and billed only to takeInvalid; missing verify fails fast.
	let asyncInvalidCalls = 0
	const asyncPost = handler({
		verify: async () => { throw new Error('async mismatch') },
		take: async () => assert.fail('take invoked for async verify failure'),
		takeInvalid: async () => { asyncInvalidCalls++; return true },
		handle: () => assert.fail('handler invoked'),
		limit: 128
	})
	const asyncRes = await asyncPost(makeReq())
	assert.equal(asyncRes.status, 400)
	assert.equal(await asyncRes.text(), 'Verification failed')
	assert.equal(asyncInvalidCalls, 1)
	assert.throws(() => createNewsPost(/** @type {any} */ ({ take: async () => true, takeInvalid: async () => true, handle: () => ({ status: 200 }), limit: 16, maxInFlight: 1, observe() {} })), TypeError)
})

test('a refused or unavailable publish budget rejects verified requests before invoking the handler', async () => {
	/** @type {Array<[() => Promise<boolean>, number]>} */
	const cases = [[async () => false, 429], [async () => { throw Error('offline') }, 503]]
	for (const [take, status] of cases) {
		let invalidCalls = 0
		const post = handler({
			verify: acceptAll,
			take,
			takeInvalid: async () => { invalidCalls++; return true },
			handle: () => assert.fail('handler invoked'),
			limit: 128
		})
		const result = await post(new Request('http://local.invalid/', { method: 'POST', body: '{"ok":true}' }))
		assert.equal(result.status, status)
		assert.equal(invalidCalls, 0)
	}
})

test('an oversized declared or chunked body is refused before webhook verification or budget checks', async () => {
	const admitted = handler({
		verify: () => assert.fail('verify invoked'),
		take: async () => assert.fail('take invoked'),
		takeInvalid: async () => assert.fail('takeInvalid invoked'),
		handle: () => assert.fail('handler invoked')
	})
	assert.equal((await admitted({ headers: new Headers({ 'content-length': '17' }), get body() { throw Error('body was touched') } })).status, 413)
	const body = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(12))
			controller.enqueue(new Uint8Array(5))
		}
	})
	const request = { headers: new Headers(), body }
	assert.equal((await admitted(request)).status, 413)
	assert.equal(body.locked, false)
})

test('a bounded UTF-8 verified request preserves the signed text and forwards the verifier response', async () => {
	const body = '{"x":"\u00e9"}'
	const response = await handler({
		verify: ({ body: text, headers }) => {
			assert.equal(text, body)
			assert.equal(headers['x-news-signature'], 'signature')
			return true
		},
		take: async () => true,
		handle: ({ body: text, headers }) => {
			assert.equal(text, body)
			assert.equal(headers['x-news-signature'], 'signature')
			return { status: 201, body: 'received' }
		}
	})(new Request('http://local.invalid/', { method: 'POST', headers: { 'x-news-signature': 'signature' }, body }))
	assert.equal(response.status, 201)
	assert.equal(await response.text(), 'received')
})

test('slow admission reserves a bounded worker slot before touching body or Redis and releases it after completion', async () => {
	let release = (_value) => {}
	let markStarted = (_value) => {}
	const started = new Promise(resolve => { markStarted = resolve })
	const admitted = new Promise(resolve => { release = resolve })
	let calls = 0
	const post = createNewsPost({
		verify: acceptAll,
		take: () => { calls++; markStarted(undefined); return admitted },
		takeInvalid: async () => true,
		handle: () => ({ status: 200 }),
		limit: 100,
		maxInFlight: 1,
		observe() {}
	})
	const event = () => ({ request: new Request('http://local.invalid/', { method: 'POST', body: 'ok' }), platform: {} })
	const pending = post(event())
	await started
	const busyReq = { headers: new Headers(), get body() { throw Error('body was touched while busy') } }
	assert.equal((await post({ request: busyReq, platform: {} })).status, 429)
	assert.equal(calls, 1)
	release(true)
	assert.equal((await pending).status, 200)
	assert.equal((await post(event())).status, 200)
})

test('the webhook route wires signature verification, per-source invalid admission, and shared publish admission', async () => {
	const calls = { verified: [], take: 0, takeInvalid: [], handled: 0, observed: [], digests: [], digestKeys: [] }
	let allowPublish = true
	let allowInvalid = true
	const deps = {
		newsWebhook: { handle: async () => { calls.handled++; return { status: 200, body: 'OK' } } },
		verifyNewsRequest: ({ headers }) => {
			calls.verified.push(headers['x-news-signature'] ?? null)
			if (headers['x-news-signature'] !== 'valid-sig') throw new Error('invalid signature')
			return { id: 'ok' }
		},
		NEWS_LIMITS,
		newsStore: () => ({
			take: async () => { calls.take++; return allowPublish },
			takeInvalid: async (src) => { calls.takeInvalid.push(src); return allowInvalid }
		}),
		recordWebhook: (status) => calls.observed.push(status),
		createNewsPost,
		redis: { redis: {}, key: (k) => k },
		sourceDigest: async (_client, secretKey, address) => {
			calls.digestKeys.push(secretKey)
			calls.digests.push(address)
			return `digest:${address}`
		}
	}
	let source = readFileSync(new URL('../../src/routes/api/demos/news/webhook/+server.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter((node) => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = `newsRouteTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	let route
	try {
		route = await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${source}`).toString('base64'))
	} finally { delete globalThis[key] }

	// Unsigned request spends only takeInvalid with the peer's sourceDigest.
	const badReq = () => ({
		request: new Request('http://local.invalid/', { method: 'POST', body: '{}' }),
		platform: {},
		getClientAddress: () => '203.0.113.9'
	})
	assert.equal((await route.POST(badReq())).status, 400)
	allowInvalid = false
	assert.equal((await route.POST(badReq())).status, 429)
	assert.equal(calls.take, 0)
	assert.equal(calls.handled, 0)
	assert.deepEqual(calls.takeInvalid, ['digest:203.0.113.9', 'digest:203.0.113.9'])

	// Signed request from another source bypasses takeInvalid and uses shared publish take().
	const goodReq = () => ({
		request: new Request('http://local.invalid/', { method: 'POST', headers: { 'x-news-signature': 'valid-sig' }, body: '{}' }),
		platform: {},
		getClientAddress: () => '203.0.113.10'
	})
	assert.equal((await route.POST(goodReq())).status, 200)
	assert.equal(calls.take, 1)
	assert.equal(calls.handled, 1)

	// Dropping take() from the route fails this 429 assertion.
	allowPublish = false
	assert.equal((await route.POST(goodReq())).status, 429)
	assert.equal(calls.take, 2)
	assert.equal(calls.handled, 1)
	assert.deepEqual(calls.verified, [null, null, 'valid-sig', 'valid-sig'])
	assert.deepEqual(calls.digests, ['203.0.113.9', '203.0.113.9'])
	assert.deepEqual(calls.digestKeys, ['identity-source-secret', 'identity-source-secret'])
	assert.deepEqual(calls.observed, [400, 429, 200, 429])
})
