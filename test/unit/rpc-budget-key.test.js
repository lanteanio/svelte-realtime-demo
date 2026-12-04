import assert from 'node:assert/strict'
import { test } from 'node:test'
import { anonymousRpcIdentity, anonymousSourceUuid, attachSourceDigest, rpcBudgetKey, rpcSourceBudgetKey, sourceDigest, sourceDigestOf } from '../../src/lib/server/rpc-budget-key.js'

function storage() {
	const keys = new Map()
	return {
		get: async key => keys.get(key) ?? null,
		async set(key, value) { if (!keys.has(key)) keys.set(key, value) },
		clear() { keys.clear() }
	}
}
const limitKey = user => rpcBudgetKey({ getUserData: () => ({ ...user }) })

test('replicas agree on each new anonymous source credential, including after key replacement', async () => {
	const shared = storage()
	const budget = async (id, address) => limitKey(anonymousRpcIdentity({ id }, await sourceDigest(shared, 'secret', address)))
	const [a, b] = await Promise.all([budget('first', '192.0.2.1'), budget('second', '::ffff:192.0.2.1')])
	assert.match(a, /^anonymous:[0-9a-f]{64}$/)
	assert.equal(a, b)
	assert.notEqual(a, await budget('third', '192.0.2.2'))
	shared.clear()
	const newA = await budget('later', '192.0.2.1')
	assert.notEqual(newA, a)
	assert.equal(await budget('another', '192.0.2.1'), newA)
	assert.ok(!JSON.stringify(anonymousRpcIdentity({ id: 'guest' }, newA)).includes(newA))
})

test('IPv6 aliases and addresses inside a subnet share a source digest', async () => {
	const shared = storage()
	const digest = address => sourceDigest(shared, 'secret', address)
	assert.equal(await digest('2001:db8:1234:abcd::1'), await digest('2001:0db8:1234:abcd:0:0:0:ffff'))
	assert.notEqual(await digest('2001:db8:1234:abce::1'), await digest('2001:db8:1234:abcd::1'))
})

test('HTTP-issued identities keep independent budgets behind one address while carrying their peer source digest', async () => {
	const shared = storage()
	const digest = await sourceDigest(shared, 'secret', '192.0.2.1')
	const one = attachSourceDigest({ id: 'one', remoteAddress: '192.0.2.1' }, digest)
	const two = attachSourceDigest({ id: 'two', remoteAddress: '192.0.2.1' }, digest)
	assert.equal(limitKey(one), 'user:one')
	assert.equal(limitKey(two), 'user:two')
	assert.equal(sourceDigestOf({ ...one }), digest)
	assert.equal(sourceDigestOf({ ...two }), digest)
	const sourceKey = user => rpcSourceBudgetKey({ getUserData: () => ({ ...user }) })
	assert.match(sourceKey(one), /^source:[a-f0-9]{64}$/)
	assert.equal(sourceKey(one), sourceKey(two))
	assert.equal(sourceKey(one), sourceKey(anonymousRpcIdentity({}, digest)))
	assert.ok(!JSON.stringify(one).includes(digest))
})

test('proxy-derived sources require a configured direct-peer allowlist', async () => {
	const shared = storage()
	const unsafe = { ADDRESS_HEADER: 'x-forwarded-for' }
	const trusted = { ...unsafe, TRUSTED_PROXIES: '127.0.0.1/32' }
	assert.equal(await sourceDigest(shared, 'secret', '192.0.2.1', unsafe), await sourceDigest(shared, 'secret', '192.0.2.2', unsafe))
	assert.notEqual(await sourceDigest(shared, 'secret', '192.0.2.1', trusted), await sourceDigest(shared, 'secret', '192.0.2.2', trusted))
})

test('anonymousSourceUuid derives a deterministic non-zero v5 UUID per source and namespace', () => {
	const a = anonymousSourceUuid('a'.repeat(64), 'board-capacity')
	const b = anonymousSourceUuid('a'.repeat(64), 'board-capacity')
	const otherSource = anonymousSourceUuid('b'.repeat(64), 'board-capacity')
	const otherNs = anonymousSourceUuid('a'.repeat(64), 'other-scope')
	assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
	assert.equal(a, b)
	assert.notEqual(a, otherSource)
	assert.notEqual(a, otherNs)
	assert.notEqual(a, '00000000-0000-0000-0000-000000000000')
	assert.throws(() => anonymousSourceUuid(''), TypeError)
})
