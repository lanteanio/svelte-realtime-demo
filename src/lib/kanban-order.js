/** @param {unknown} value */
export function isCardRecord(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		&& 'title' in value && typeof value.title === 'string'
}

/**
 * Concurrent moves may leave more than one order entry for a card. Every
 * replica reads the columns in the same order, so the first entry wins.
 * The underlying CRDT is only changed by an explicit edit.
 * @param {unknown[][]} lists
 * @param {{get: (id: string) => unknown}} cards
 * @returns {string[][]}
 */
export function cardIdsByColumn(lists, cards) {
	const seen = new Set()
	return lists.map((list) => {
		const ids = []
		for (const id of list) {
			if (typeof id !== 'string' || seen.has(id) || !isCardRecord(cards.get(id))) continue
			seen.add(id)
			ids.push(id)
		}
		return ids
	})
}

/**
 * @param {{toArray: () => unknown[], delete: (index: number) => void}} order
 * @param {string} id
 */
export function removeCardId(order, id) {
	const entries = order.toArray()
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i] === id) order.delete(i)
	}
}
