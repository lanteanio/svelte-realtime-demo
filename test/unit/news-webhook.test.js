import assert from 'node:assert/strict'
import test from 'node:test'
import { createNewsPost } from '../../src/lib/server/news-webhook.js'

function handler(take, handle, limit = 16) {
	const post = createNewsPost({ take, handle, limit, maxInFlight: 16, observe() {} })
	return request => post({ request, platform: {} })
}

test('a refused or unavailable admission decision precedes reading the request body', async () => {
	for (const [take, status] of [[async () => false, 429], [async () => { throw Error('offline') }, 503]]) {
		const request = { headers: new Headers(), get body() { throw Error('body was touched') } }
		const result = await handler(take, () => assert.fail('handler invoked'))(request)
		assert.equal(result.status, status)
	}
})

test('an oversized declared or chunked body is refused before webhook verification', async () => {
	const admitted = handler(async () => true, () => assert.fail('handler invoked'))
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

test('a bounded UTF-8 request preserves the signed text and forwards the verifier response', async () => {
	const body = '{"x":"\u00e9"}'
	const response = await handler(async () => true, ({ body: text, headers }) => {
		assert.equal(text, body)
		assert.equal(headers['x-news-signature'], 'signature')
		return { status: 201, body: 'received' }
	})(new Request('http://local.invalid/', { method: 'POST', headers: { 'x-news-signature': 'signature' }, body }))
	assert.equal(response.status, 201)
	assert.equal(await response.text(), 'received')
})

test('slow admission reserves a bounded worker slot and releases it after completion', async () => {
	let release = (_value) => {}
	const admitted = new Promise(resolve => { release = resolve })
	let calls = 0
	const post = createNewsPost({
		take: () => { calls++; return admitted }, handle: () => ({ status: 200 }),
		limit: 100, maxInFlight: 1, observe() {}
	})
	const event = () => ({ request: new Request('http://local.invalid/', { method: 'POST', body: 'ok' }), platform: {} })
	const pending = post(event())
	assert.equal((await post(event())).status, 429)
	assert.equal(calls, 1)
	release(true)
	assert.equal((await pending).status, 200)
	assert.equal((await post(event())).status, 200)
})
