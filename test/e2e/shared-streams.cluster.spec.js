import { expect, test } from '@playwright/test'
import { entryRows, postEntry, queuedRows, reconnect, simulateOffline } from './offline-helpers.js'
import { alternate, openStream, withReplicas } from './stream-session.js'

// Each pair of turns gives each browser one local and one remote creation.
// Each browser also toggles a peer's todo and removes its own.
const budgets = {
	chat: { calls: ['chat/sendMessage'], framesOut: 4, framesIn: 8, bytesOut: 1024, bytesIn: 2048 },
	guestbook: { calls: ['offline/addEntry'], framesOut: 4, framesIn: 6, bytesOut: 1024, bytesIn: 2048 },
	todos: { calls: ['todos-rollback/addTodo', 'todos-rollback/toggleTodo', 'todos-rollback/removeTodo'],
		framesOut: 6, framesIn: 12, bytesOut: 1536, bytesIn: 4096 }
}

async function openPeer({ scoped }, room) {
	const [chat, guestbook, todos] = await Promise.all([
		openStream(scoped, 'chat/' + room, 'chat:' + room, budgets.chat.calls),
		openStream(scoped, 'offline', 'offline:entries', budgets.guestbook.calls),
		openStream(scoped, 'todos-rollback', 'todos', budgets.todos.calls)
	])
	await expect(guestbook.page.getByTestId('off-pending-count')).toHaveText('0')
	await expect(todos.page.getByTestId('todos')).toHaveAttribute('data-hydrated', 'true')
	await expect(chat.page.getByTestId('message-input')).toBeEnabled()
	return { chat: chat.page, guestbook: guestbook.page, todos: todos.page, streams: { chat, guestbook, todos } }
}

function todo(peer, text) {
	return peer.todos.getByTestId('todos').locator('li', { hasText: text })
}

async function exchange(writer, reader, text) {
	await Promise.all([
		writer.chat.getByTestId('message-input').fill(text),
		writer.todos.getByTestId('todo-input').fill(text),
		postEntry(writer.guestbook, text)
	])
	await Promise.all([
		writer.chat.getByTestId('send-button').click(),
		writer.todos.getByTestId('add-button').click()
	])
	const peers = [writer, reader]
	await Promise.all(peers.flatMap(peer => [
		expect(peer.chat.getByTestId('messages').locator('li', { hasText: text })).toHaveCount(1),
		expect(entryRows(peer.guestbook, text)).toHaveCount(1),
		expect(todo(peer, text)).toHaveCount(1),
		expect(todo(peer, text).getByRole('checkbox')).not.toBeChecked()
	]))
	await todo(reader, text).getByRole('checkbox').check()
	await expect(todo(writer, text).getByRole('checkbox')).toBeChecked()
	await todo(writer, text).locator('[data-testid^="todo-remove-"]').click()
	await Promise.all(peers.map(peer => expect(todo(peer, text)).toHaveCount(0)))
}

function checkTraffic(sample, pairs) {
	for (const [name, { sent, received }] of Object.entries(sample)) {
		const limit = budgets[name]
		expect(received.frames, name + ' peer deliveries').toBeGreaterThanOrEqual(pairs)
		expect(sent.frames / pairs, name + ' frames sent').toBeLessThanOrEqual(limit.framesOut)
		expect(received.frames / pairs, name + ' frames received').toBeLessThanOrEqual(limit.framesIn)
		expect(sent.bytes / pairs, name + ' bytes sent').toBeLessThanOrEqual(limit.bytesOut)
		expect(received.bytes / pairs, name + ' bytes received').toBeLessThanOrEqual(limit.bytesIn)
	}
}

test('public chat, guestbook and todos stay live between tenant sessions on different replicas', async ({ browser, baseURL }) => {
	test.setTimeout(240_000)
	await withReplicas(browser, baseURL, async replicas => {
		const room = 'streams-' + Date.now()
		const peers = await Promise.all(replicas.map(replica => openPeer(replica, room)))
		const history = [room + ' ready']
		await exchange(...peers, history[0])
		const { samples, pairs } = await alternate('stream', peers, 32, 4000, async (writer, reader, index) => {
			const text = room + ' turn ' + index + '.'
			history.push(text)
			await exchange(writer, reader, text)
		})
		for (const sample of samples) checkTraffic(sample, pairs)
		for (const peer of peers) {
			await expect(peer.chat.getByTestId('messages').locator('li span:nth-child(2)')).toHaveText(history)
			await expect(todo(peer, room)).toHaveCount(0)
			await expect(entryRows(peer.guestbook, room).locator('span:last-child')).toHaveText([...history].reverse())
		}

		// During disconnection only the author sees the queued copy. On
		// recovery both browsers must see both writes confirmed by the server.
		const [a, b] = peers.map(peer => peer.guestbook)
		const queued = room + ' queued'
		const missed = room + ' missed'
		await simulateOffline(a)
		await postEntry(a, queued)
		await expect(queuedRows(a, queued)).toHaveCount(1)
		await postEntry(b, missed)
		await expect(entryRows(b, missed)).toHaveCount(1)
		await expect(entryRows(a, missed)).toHaveCount(0)
		await expect(entryRows(b, queued)).toHaveCount(0)
		await reconnect(a)
		await expect(queuedRows(a, queued)).toHaveCount(0)
		for (const page of [a, b]) {
			const entries = entryRows(page, room).locator('span:last-child')
			await expect(entries).toHaveText([queued, missed, ...[...history].reverse()])
		}
	})
})
