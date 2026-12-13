import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { createTestEnv } from 'svelte-realtime/testing'
import { REDIS_BREAKER_RESET_MS } from '../../src/lib/server/redis-breakers.js'
import { failReads } from '../fixtures/gallery-redis.js'

// Exercise the real stream loaders and dispatcher. Only the Redis reads fail.
const hooks = registerHooks({ resolve(specifier, context, next) {
	if (specifier === '$lib/server/redis') return { url: new URL('../fixtures/gallery-redis.js', import.meta.url).href, shortCircuit: true }
	if (specifier.startsWith('$lib/server/')) return { url: new URL('../../src/' + specifier.slice(1) + '.js', import.meta.url).href, shortCircuit: true }
	return next(specifier, context)
} })
let gallery, auctions, checkout
try {
	gallery = await import('../../src/live/gallery.js')
	auctions = await import('../../src/live/demos/auctions.js')
	checkout = await import('../../src/live/demos/checkout.js')
} finally { hooks.deregister() }

test('gallery, checkout and auction subscriptions can retry Redis transport failures on the same connection', async t => {
	const env = createTestEnv()
	env.register('gallery', gallery)
	env.register('demos/checkout', { count: checkout.count })
	const { createAuction, activeAuctions, recentResults } = auctions
	env.register('demos/auctions', { createAuction, activeAuctions, recentResults })
	const client = env.connect({ id: crypto.randomUUID() })
	t.after(() => { client.disconnect(); env.cleanup() })
	failReads(new Error('Connection is closed.'))
	await assert.rejects(client.call('demos/auctions/createAuction', {
		item: 'Clock', startingPrice: 10, reservePrice: 15, durationSec: 5, inviteOnline: true
	}), { code: 'SERVICE_UNAVAILABLE', retryAfter: REDIS_BREAKER_RESET_MS })

	for (const path of ['demos/checkout/count', 'gallery/onlineCount', 'gallery/boardCounts', 'gallery/recipients', 'demos/auctions/activeAuctions', 'demos/auctions/recentResults']) {
		for (const failure of [Object.assign(new Error(), { code: 'ECONNRESET' }), new Error('Command timed out')]) {
			failReads(failure)
			const stream = client.subscribe(path)
			await new Promise(resolve => setImmediate(resolve))
			assert.equal(stream.error?.code, 'SERVICE_UNAVAILABLE', path)
			assert.equal(stream.error?.retryAfter, REDIS_BREAKER_RESET_MS, path)
		}
		failReads(null)
		const stream = client.subscribe(path)
		assert.deepEqual(await stream.waitFor(value => value !== undefined), path === 'gallery/onlineCount' ? 1 : path === 'demos/checkout/count' ? 0 : [])
	}
})
