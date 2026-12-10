import assert from 'node:assert/strict'
import test from 'node:test'
import { buyerName, saleRecord } from '../../src/lib/server/flash-purchases.js'

test('a buyer name never carries a lone surrogate into the stored sale', () => {
	assert.equal(buyerName('\ud800'), '\ufffd')
	assert.equal(buyerName('visitor \udfff'), 'visitor \ufffd')
	assert.equal(buyerName('\udbff\ud800 x'), '\ufffd\ufffd x')
	assert.equal(buyerName('Zo\u00eb \ud83d\ude00'), 'Zo\u00eb \ud83d\ude00')
	// A cut at the limit drops the half of a pair it would split.
	assert.equal(buyerName('a'.repeat(39) + '\ud83d\ude00'), 'a'.repeat(39))
	assert.equal(buyerName('a'.repeat(41)), 'a'.repeat(40))
	for (const missing of [undefined, null, '', 42]) assert.equal(buyerName(missing), '(unknown)')
})

test('a sale built from a legacy profile name serializes without a lone surrogate escape', () => {
	const sale = saleRecord(
		{ id: 'phone', name: 'Wireless earbuds', salePrice: 29 },
		{ id: '6f0a4c84-1b67-4d0b-9e47-6a3c51c1f6a2', name: '\ud800 visitor', color: '#ff0000' },
		1_700_000_000_000
	)
	assert.equal(sale.buyerName, '\ufffd visitor')
	assert.doesNotMatch(JSON.stringify(sale), /\\ud[89a-f][0-9a-f]{2}/i)
	assert.deepEqual({ ...sale, id: 'x' }, {
		id: 'x',
		productId: 'phone',
		productName: 'Wireless earbuds',
		salePrice: 29,
		buyerId: '6f0a4c84-1b67-4d0b-9e47-6a3c51c1f6a2',
		buyerName: '\ufffd visitor',
		buyerColor: '#ff0000',
		ts: 1_700_000_000_000
	})
	assert.match(sale.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
	const anonymous = saleRecord({ id: 'watch', name: 'Smart watch', salePrice: 119 }, null, 1)
	assert.deepEqual([anonymous.buyerId, anonymous.buyerName, anonymous.buyerColor], [null, '(unknown)', '#888888'])
})
