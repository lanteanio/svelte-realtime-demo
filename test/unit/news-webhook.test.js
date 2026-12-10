import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { createNewsPost } from '../../src/lib/server/news-webhook.js'
import { NEWS_LIMITS, NEWS_PUBLISH_SOURCE, NewsPublishLimitError } from '../../src/lib/server/news-stories.js'

const acceptAll = () => true
const rejectAll = () => { throw new Error('invalid signature') }

/** @param {any} [options] */
function handler({ verify = acceptAll, takeInvalid = async () => true, sourceKey = async () => 'src-a', handle = () => ({ status: 200 }), limit = 16, bodyDeadlineMs = 1000, maxInFlight = 16, maxInFlightPerSource = NEWS_LIMITS.httpInFlightPerSource } = {}) {
	const post = createNewsPost({ verify, takeInvalid, sourceKey, handle, limit, bodyDeadlineMs, maxInFlight, maxInFlightPerSource, observe() {} })
	return (request, address = '198.51.100.1') => post({ request, platform: {}, getClientAddress: () => address })
}

test('unsigned or invalid requests spend only the per-source invalid budget and never touch the publish budget', async () => {
	let invalidCalls = 0
	const post = handler({
		verify: rejectAll,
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

	// Async rejecting verify is awaited and billed only to takeInvalid; missing verify fails fast.
	let asyncInvalidCalls = 0
	const asyncPost = handler({
		verify: async () => { throw new Error('async mismatch') },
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

test('a publish allowance failure returns 429 and a store failure returns 503', async () => {
	/** @type {Array<[Error, number]>} */
	const cases = [[new NewsPublishLimitError('limit reached'), 429], [new Error('offline'), 503]]
	for (const [error, status] of cases) {
		let invalidCalls = 0
		const post = handler({
			verify: acceptAll,
			takeInvalid: async () => { invalidCalls++; return true },
			handle: () => { throw error },
			limit: 128
		})
		const result = await post(new Request('http://local.invalid/', { method: 'POST', body: '{"ok":true}' }))
		assert.equal(result.status, status)
		assert.equal(result.headers.get('retry-after'), status === 429 ? '60' : null)
		assert.equal(invalidCalls, 0)
	}
})

test('an oversized declared body is refused before admission and a chunked overflow spends the invalid allowance', async () => {
	const declared = handler({
		verify: () => assert.fail('verify invoked'),
		sourceKey: async () => assert.fail('source lookup invoked'),
		takeInvalid: async () => assert.fail('takeInvalid invoked'),
		handle: () => assert.fail('handler invoked'),
		maxInFlight: 1
	})
	assert.equal((await declared({ headers: new Headers({ 'content-length': '17' }), get body() { throw Error('body was touched') } })).status, 413)

	// The overflow arrives only after the slot was held while the body was read.
	const charges = []
	const chunked = handler({
		verify: () => assert.fail('verify invoked'),
		takeInvalid: async (source) => { charges.push(source); return true },
		handle: () => assert.fail('handler invoked')
	})
	const body = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(12))
			controller.enqueue(new Uint8Array(5))
		}
	})
	const request = { headers: new Headers(), body }
	assert.equal((await chunked(request)).status, 413)
	assert.equal(body.locked, false)
	assert.deepEqual(charges, ['src-a'])
})

test('an aborted, malformed or missing body spends the invalid allowance like a timeout', async () => {
	const charges = []
	let allowed = true
	const post = handler({
		verify: () => assert.fail('verify invoked'),
		takeInvalid: async (source) => { charges.push(source); return allowed },
		handle: () => assert.fail('handler invoked')
	})
	// The adapter errors the body stream when the client goes away mid-upload.
	const aborted = () => new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('{"id":'))
			controller.error(new Error('Request aborted'))
		}
	})
	const malformed = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array([0x7b, 0xff, 0x7d]))
			controller.close()
		}
	})
	assert.equal((await post({ headers: new Headers(), body: aborted() })).status, 400)
	assert.equal((await post({ headers: new Headers(), body: malformed })).status, 400)
	assert.equal((await post({ headers: new Headers(), body: null })).status, 400)
	assert.deepEqual(charges, ['src-a', 'src-a', 'src-a'])
	allowed = false
	const refused = await post({ headers: new Headers(), body: aborted() })
	assert.equal(refused.status, 429)
	assert.equal(await refused.text(), 'Too many invalid newsroom requests')
	assert.equal(charges.length, 4)
})

/** A request body that stays open until the test delivers it. */
function heldBody(text = 'ok') {
	let finish = () => {}
	const body = new ReadableStream({
		start(controller) {
			finish = () => {
				controller.enqueue(new TextEncoder().encode(text))
				controller.close()
			}
		}
	})
	return { body, finish: () => finish() }
}

test('a worker stays open to a new network until sixteen networks hold their whole in-flight share', async () => {
	const perSource = NEWS_LIMITS.httpInFlightPerSource
	const networks = NEWS_LIMITS.httpInFlight / perSource
	const post = handler({
		limit: NEWS_LIMITS.bodyBytes,
		bodyDeadlineMs: NEWS_LIMITS.bodyDeadlineMs,
		maxInFlight: NEWS_LIMITS.httpInFlight,
		maxInFlightPerSource: perSource
	})
	const bodies = []
	const holds = []
	const hold = (address) => {
		const held = heldBody()
		bodies.push(held)
		holds.push(post({ headers: new Headers(), body: held.body }, address))
	}
	const publish = (address) => post(new Request('http://local.invalid/', { method: 'POST', body: 'ok' }), address)

	// Fewer than ten networks must never be enough, whatever the limits say.
	const short = Math.max(networks, 10) - 1
	for (let network = 1; network <= short; network++) {
		for (let slot = 0; slot < perSource; slot++) hold(`198.51.100.${network}`)
		assert.equal((await publish('203.0.113.1')).status, 200, `${network} stalled networks leave room for another`)
	}
	assert.equal(networks, short + 1)

	// Positive control: the last network's share fills the worker.
	for (let slot = 0; slot < perSource; slot++) hold(`198.51.100.${networks}`)
	const busy = await publish('203.0.113.2')
	assert.equal(busy.status, 429)
	assert.equal(await busy.text(), 'Newsroom is busy')

	for (const held of bodies) held.finish()
	assert.deepEqual(new Set((await Promise.all(holds)).map((result) => result.status)), new Set([200]))
	assert.equal((await publish('203.0.113.3')).status, 200)
})

test('a network that has spent its invalid allowance is refused at admission without holding a slot', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
	let charges = 0
	const post = handler({
		verify: ({ body }) => { if (body !== 'signed') throw new Error('invalid signature') },
		takeInvalid: async () => { charges++; return false },
		maxInFlight: 1,
		maxInFlightPerSource: 1
	})
	const submit = (body, address) => post(new Request('http://local.invalid/', { method: 'POST', body }), address)

	const spent = await submit('forged', '198.51.100.7')
	assert.equal(spent.status, 429)
	assert.equal(await spent.text(), 'Too many invalid newsroom requests')
	assert.equal(charges, 1)

	// Neither the body nor Redis is touched once the allowance is known to be spent.
	const untouched = { headers: new Headers(), get body() { throw new Error('body read after the allowance was spent') } }
	const refused = await post(untouched, '198.51.100.7')
	assert.equal(refused.status, 429)
	assert.equal(await refused.text(), 'Too many invalid newsroom requests')
	assert.equal(refused.headers.get('retry-after'), '60')
	assert.equal(charges, 1)

	// A stalled body from that network is answered at once and leaves the
	// worker's only slot to another network.
	const stalled = heldBody()
	const pending = post({ headers: new Headers(), body: stalled.body }, '198.51.100.7')
	const other = submit('signed', '203.0.113.5')
	assert.equal((await pending).status, 429)
	assert.equal((await other).status, 200)
	assert.equal(stalled.body.locked, false)

	t.mock.timers.tick(59_000)
	const later = await post(untouched, '198.51.100.7')
	assert.equal(later.status, 429)
	assert.equal(later.headers.get('retry-after'), '1')
	t.mock.timers.tick(1_000)
	assert.equal((await submit('signed', '198.51.100.7')).status, 200)
	assert.equal(charges, 1)
})

test('a worker remembers a bounded number of spent networks and forgets the oldest first', async () => {
	const post = handler({
		verify: ({ body }) => { if (body !== 'signed') throw new Error('invalid signature') },
		takeInvalid: async () => false
	})
	const submit = (body, address) => post(new Request('http://local.invalid/', { method: 'POST', body }), address)
	const address = (n) => `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`
	const remembered = 4096
	for (let n = 0; n <= remembered; n++) assert.equal((await submit('forged', address(n))).status, 429)
	assert.equal((await submit('signed', address(1))).status, 429, 'a recent spent network is still refused')
	assert.equal((await submit('signed', address(remembered))).status, 429)
	assert.equal((await submit('signed', address(0))).status, 200, 'the oldest spent network was forgotten')
})

test('the webhook refuses to start with a missing or non-positive limit', () => {
	const options = {
		verify: acceptAll,
		takeInvalid: async () => true,
		sourceKey: async () => 'src-a',
		handle: () => ({ status: 200 }),
		limit: 16,
		bodyDeadlineMs: 1000,
		maxInFlight: 16,
		maxInFlightPerSource: 2,
		observe() {}
	}
	assert.equal(typeof createNewsPost(options), 'function')
	for (const key of ['limit', 'bodyDeadlineMs', 'maxInFlight', 'maxInFlightPerSource']) {
		for (const value of [undefined, null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '16']) {
			assert.throws(() => createNewsPost({ ...options, [key]: value }), TypeError, `${key}: ${String(value)}`)
		}
	}
	for (const key of ['takeInvalid', 'sourceKey', 'handle', 'observe']) {
		assert.throws(() => createNewsPost({ ...options, [key]: undefined }), TypeError, key)
	}
})

test('a bounded UTF-8 verified request preserves the signed text and forwards the verifier response', async () => {
	const body = '{"x":"\u00e9"}'
	const response = await handler({
		verify: ({ body: text, headers }) => {
			assert.equal(text, body)
			assert.equal(headers['x-news-signature'], 'signature')
			return true
		},
		handle: ({ body: text, headers }) => {
			assert.equal(text, body)
			assert.equal(headers['x-news-signature'], 'signature')
			assert.equal(headers[NEWS_PUBLISH_SOURCE], 'src-a')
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
		sourceKey: async () => 'src-a',
		takeInvalid: async () => true,
		handle: async () => { calls++; markStarted(undefined); await admitted; return { status: 200 } },
		limit: 100,
		bodyDeadlineMs: 1000,
		maxInFlight: 1,
		maxInFlightPerSource: NEWS_LIMITS.httpInFlightPerSource,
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

test('one network shares its pending slots while another network can publish', async () => {
	let release = (_value) => {}
	const pending = new Promise(resolve => { release = resolve })
	const post = handler({
		handle: async ({ body }) => {
			if (body === 'pending') await pending
			return { status: 200 }
		}
	})
	const submit = (body, address) => post(new Request('http://local.invalid/', { method: 'POST', body }), address)
	const first = submit('pending', '2001:db8:1::1')
	const second = submit('pending', '2001:db8:1::2')
	try {
		const blocked = await post({ get body() { throw new Error('body read before admission') } }, '2001:db8:1::3')
		assert.equal(blocked.status, 429)
		assert.equal(blocked.headers.get('retry-after'), '1')
		assert.equal(await blocked.text(), 'Your network has too many pending newsroom requests')
		assert.equal((await submit('ready', '2001:db8:2::1')).status, 200)
	} finally {
		release(undefined)
		assert.deepEqual((await Promise.all([first, second])).map(result => result.status), [200, 200])
	}
	assert.equal((await submit('ready', '2001:db8:1::3')).status, 200)
})

test('the body deadline charges the invalid allowance and releases the worker slot', async () => {
	let canceled = false
	let allowed = true
	const charges = []
	const incomplete = () => new ReadableStream({
		start(controller) { controller.enqueue(new TextEncoder().encode('partial')) },
		cancel() { canceled = true }
	})
	const post = handler({
		bodyDeadlineMs: 20,
		maxInFlight: 1,
		takeInvalid: async source => { charges.push(source); return allowed }
	})
	const body = incomplete()
	const response = await post({ headers: new Headers(), body })
	assert.equal(response.status, 408)
	assert.equal(canceled, true)
	assert.equal(body.locked, false)
	allowed = false
	const refused = await post({ headers: new Headers(), body: incomplete() })
	assert.equal(refused.status, 429)
	assert.equal(refused.headers.get('retry-after'), '60')
	assert.deepEqual(charges, ['src-a', 'src-a'])
	// The spent network is now refused at admission; the slot it held is free for another.
	assert.equal((await post(new Request('http://local.invalid/', { method: 'POST', body: 'ok' }))).status, 429)
	assert.equal((await post(new Request('http://local.invalid/', { method: 'POST', body: 'ok' }), '203.0.113.20')).status, 200)
	assert.deepEqual(charges, ['src-a', 'src-a'])
})

test('the webhook route wires signature verification, per-source invalid admission, and shared publish admission', async () => {
	const calls = { verified: [], takeInvalid: [], handled: [], observed: [], digests: [], digestKeys: [] }
	let allowPublish = true
	let allowInvalid = true
	const deps = {
		newsWebhook: { handle: async ({ headers }) => {
			calls.handled.push(headers[NEWS_PUBLISH_SOURCE])
			if (!allowPublish) throw new NewsPublishLimitError('publish allowance reached')
			return { status: 200, body: 'OK' }
		} },
		verifyNewsRequest: ({ headers }) => {
			calls.verified.push(headers['x-news-signature'] ?? null)
			if (headers['x-news-signature'] !== 'valid-sig') throw new Error('invalid signature')
			return { id: 'ok' }
		},
		NEWS_LIMITS,
		newsStore: () => ({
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
	assert.deepEqual(calls.handled, [])
	assert.deepEqual(calls.takeInvalid, ['digest:203.0.113.9', 'digest:203.0.113.9'])

	// Verified requests carry the server's digest into the webhook transform.
	const goodReq = () => ({
		request: new Request('http://local.invalid/', { method: 'POST', headers: { 'x-news-signature': 'valid-sig', 'news-publish-source': 'ignored' }, body: '{}' }),
		platform: {},
		getClientAddress: () => '203.0.113.10'
	})
	assert.equal((await route.POST(goodReq())).status, 200)

	allowPublish = false
	assert.equal((await route.POST(goodReq())).status, 429)
	assert.deepEqual(calls.handled, ['digest:203.0.113.10', 'digest:203.0.113.10'])
	assert.deepEqual(calls.verified, [null, null, 'valid-sig', 'valid-sig'])
	assert.deepEqual(calls.digests, ['203.0.113.9', '203.0.113.9', '203.0.113.10', '203.0.113.10'])
	assert.deepEqual(calls.digestKeys, Array(4).fill('identity-source-secret'))
	assert.deepEqual(calls.observed, [400, 429, 200, 429])
})
