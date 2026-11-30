import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renewOccupiedChatRooms } from '../../src/lib/server/chat-membership.js'

test('room refresh counts actual data and presence subscriptions across all demo scopes', async () => {
	const actual = new Set(['demos:chat:one', '@t/acme/demos:chat:two:presence', '@t/globex/demos:chat:three'])
	const refreshed = []
	await renewOccupiedChatRooms({
		tracked: async () => ['one', 'two', 'three', 'idle'],
		renew: async rooms => refreshed.push(...rooms)
	}, { subscribers: topic => Number(actual.has(topic)) })
	assert.deepEqual(refreshed, ['one', 'two', 'three'])
})
