import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cardIdsByColumn, isCardRecord, removeCardId } from '../../src/lib/kanban-order.js'

test('a merged order lists complete cards once and preserves their relative order', () => {
	const cards = new Map([
		['a', { title: 'First' }], ['b', { title: 'Second' }], ['c', { title: 'Third' }],
		['pending', null], ['invalid', { title: 7 }]
	])
	const lists = [['a', 'pending', 'a', 'invalid', 'b'], ['b', 'c'], ['missing', false]]
	const ordered = cardIdsByColumn(lists)
	const visible = () => ordered.map(ids => ids.filter(id => isCardRecord(cards.get(id))))
	assert.deepEqual(visible(), [['a', 'b'], ['c'], []])
	cards.set('pending', { title: 'Now ready' })
	cards.set('missing', { title: 'Arrived after its order entry' })
	assert.deepEqual(visible(), [['a', 'pending', 'b'], ['c'], ['missing']])
})

test('an edit removes all positions for the selected card without shifting its neighbours out', () => {
	const entries = ['a', 'b', 'b', 'c', 'b']
	removeCardId({ toArray: () => entries.slice(), delete: i => entries.splice(i, 1) }, 'b')
	assert.deepEqual(entries, ['a', 'c'])
})
