import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseAst } from 'vite'
import { LiveError } from 'svelte-realtime/server'
import { TOPICS } from '../../src/lib/server/topics.js'
import { topicDenial } from '../../src/lib/server/subscribe-hooks.js'
import { publishToEveryScope } from '../../src/lib/server/tenants.js'
import { validRoomId } from '../../src/lib/server/chat-rooms.js'

// sendMessage as declared in src/live/demos/chat.js, with the idempotency
// wrapper peeled off and the room store replaced by a recorder.
function sendMessageWith() {
	const source = readFileSync(new URL('../../src/live/demos/chat.js', import.meta.url), 'utf8')
	const nodes = (/** @type {any} */ (parseAst(source))).body
	const declared = (name) => nodes.map((node) => node.type === 'ExportNamedDeclaration' ? node.declaration : node)
		.find((node) => (node?.type === 'FunctionDeclaration' && node.id?.name === name)
			|| (node?.type === 'VariableDeclaration' && node.declarations.some((d) => d.id?.name === name)))
	const bodies = ['requireRoomId', 'sendMessage'].map((name) => {
		const declaration = declared(name)
		assert.ok(declaration, `chat.js declares ${name}`)
		return source.slice(declaration.start, declaration.end)
	}).join('\n')
	const writes = []
	const live = { idempotent: (_options, handler) => handler }
	const pushMessage = async (roomId) => { writes.push(['store', roomId]) }
	const sendMessage = new Function('live', 'LiveError', 'TOPICS', 'topicDenial', 'validRoomId', 'publishToEveryScope', 'pushMessage', 'idempotencyStore',
		`${bodies}; return sendMessage`)(live, LiveError, TOPICS, topicDenial, validRoomId, publishToEveryScope, pushMessage, {})
	const ctx = {
		user: { id: '11111111-1111-4111-8111-111111111111', name: 'Visitor', color: '#112233', org: 'acme' },
		publish: (topic, event) => { writes.push(['publish', null, topic, event]) },
		tenant: (id) => ({ publish: (topic, event) => { writes.push(['publish', id, topic, event]) } })
	}
	return { send: (roomId, text) => sendMessage(ctx, roomId, text), writes }
}

test('a post to the members-only room is refused before the room store or a publish is touched', async () => {
	for (const roomId of ['private', ['private'], 'private:presence']) {
		const { send, writes } = sendMessageWith()
		await assert.rejects(send(roomId, 'hello'), (error) => error instanceof LiveError && error.code === 'FORBIDDEN', JSON.stringify(roomId))
		assert.deepEqual(writes, [], JSON.stringify(roomId))
	}
})

test('a post to an open room reaches the store and is published', async () => {
	const { send, writes } = sendMessageWith()
	const message = await send('general', 'hello')
	assert.equal(message.text, 'hello')
	assert.deepEqual(writes, [
		['store', 'general'],
		['publish', null, TOPICS.demoChatRoom('general'), 'created'],
		['publish', 'acme', TOPICS.demoChatRoom('general'), 'created'],
		['publish', 'globex', TOPICS.demoChatRoom('general'), 'created']
	])
})
