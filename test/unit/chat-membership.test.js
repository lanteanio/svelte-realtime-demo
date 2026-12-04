import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renewOccupiedChatRooms } from '../../src/lib/server/chat-membership.js'
import { attachSourceDigest } from '../../src/lib/server/rpc-budget-key.js'

test('room refresh counts actual data and presence subscriptions across all demo scopes', async () => {
	const ownerSource = 'a'.repeat(64)
	const otherSource = 'b'.repeat(64)
	const actual = new Map([
		['demos:chat:one', ownerSource],
		['@t/acme/demos:chat:two:presence', ownerSource],
		['@t/globex/demos:chat:three', otherSource],
		['@t/globex/demos:chat:foreign', otherSource]
	])
	const refreshed = []
	await renewOccupiedChatRooms({
		trackedSources: async () => [['one', ownerSource], ['two', ownerSource], ['three', ''], ['foreign', ownerSource], ['idle', ownerSource]],
		renew: async rooms => refreshed.push(...rooms)
	}, {
		subscribers: topic => Number(actual.has(topic)),
		forEachSubscriber: (topic, fn) => fn(null, attachSourceDigest({}, actual.get(topic)))
	})
	assert.deepEqual(refreshed, ['one', 'two', 'three'])
})
