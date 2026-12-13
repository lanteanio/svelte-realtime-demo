import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import * as Y from 'yjs'
import { createDemoDocuments } from '../../src/lib/server/demo-documents.js'
import { DEMO_DOCUMENT_LIMITS, DOCUMENT_RESET_BYTES } from '../../src/lib/server/document-limits.js'
import { TOPICS } from '../../src/lib/server/topics.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')

const page = 'kanban'
const editor = 'collab-editor'
const topic = id => TOPICS.demoKanbanBoard + ':' + id

function setup(t) {
	const prefix = 'documents:' + randomUUID() + ':'
	const clients = Array.from({ length: 4 }, () => createRedisClient({ url: process.env.REDIS_TEST_URL, autoShutdown: false }).redis)
	const workers = clients.map(redis => createDemoDocuments(redis, prefix))
	const key = prefix + 'demos:kanban:doc:'
	const snapshot = key + 'snapshot'
	const generation = key + 'generation'
	t.after(async () => {
		for (const worker of workers) worker.stop()
		await clients[0].del(...[page, editor].flatMap(slug =>
			['generation', 'snapshot'].map(field => prefix + 'demos:' + slug + ':doc:' + field)))
		await Promise.all(clients.map(client => client.quit()))
	})
	return { workers, redis: clients[0], snapshot, generation }
}

const socket = () => ({ events: [], send(raw) { this.events.push(JSON.parse(raw)) } })

test('an unsuccessful first sync does not hold a replacement document open', async t => {
	const { workers: [worker], redis, generation } = setup(t)
	const old = await worker.generation(page)
	const failed = { ...socket(), getTopics: () => [] }
	const active = { ...socket(), getTopics: () => ['@t/acme/' + topic(old)] }
	await worker.sync(failed, page, old, 1)
	await worker.sync(active, page, old, 1)
	// Only the second client reached subscription. The first client
	// destroys its failed replica without sending a close RPC.
	await redis.del(generation)
	await worker.refresh()
	const current = await worker.generation(page)
	assert.notEqual(current, old)
	assert.equal(failed.events[0].data.generation, current)
	await worker.sync(failed, page, current, 2)
	await assert.rejects(worker.sync(active, page, current, 2), { code: 'UNAVAILABLE' })
	worker.release(active, page, old, 1)
	await worker.sync(active, page, current, 2)
})

test('one relay and one lease serve the gallery, including a tenant-only worker', async t => {
	const { workers: [a, b] } = setup(t)
	const id = await a.generation(page)
	const local = '@t/acme/' + topic(id)
	const remote = '@t/globex/' + topic(id)
	await a.sync(socket(), page, id, 1)
	await b.sync(socket(), page, id, 1)
	await a.persist(page).load(local)
	await b.persist(page).load(remote)
	let peer
	const seen = []
	const leases = []
	const from = a.coordinate({
		onMessage() {},
		relayUpdate(...args) { peer.onUpdate(...args) },
		acquirePersistDetailed(name) { leases.push(name) }
	})
	const to = b.coordinate({
		onMessage(handlers) { peer = handlers },
		acquirePersistDetailed(name) { leases.push(name) }
	})
	from.onMessage({ onUpdate: (_key, name) => seen.push(['a', name]) })
	to.onMessage({ onUpdate: (_key, name) => seen.push(['b', name]) })
	const doc = new Y.Doc()
	doc.getMap('cards').set('first', { title: 'Shared' })
	from.relayUpdate('board', local, Y.encodeStateAsUpdate(doc))
	assert.deepEqual(seen, [['a', topic(id)], ['a', remote], ['b', topic(id)], ['b', local], ['b', remote]])
	assert.deepEqual(await b.persist(page).load(remote), Y.encodeStateAsUpdate(doc))
	from.acquirePersistDetailed(local)
	to.acquirePersistDetailed(remote)
	assert.deepEqual(leases, [topic(id), topic(id)])
})

test('the daily deadline stays fixed across edits and resets every mounted scope', async t => {
	const { workers, redis, generation, snapshot } = setup(t)
	const old = await workers[0].generation(page)
	const [seconds] = await redis.time()
	const deadline = await redis.expiretime(generation)
	assert.equal(deadline % 86400, 2 * 3600)
	assert.ok(deadline > Number(seconds) && deadline <= Number(seconds) + 86400)
	const text = new Y.Doc()
	text.getText('body').insert(0, 'old')
	const bytes = Y.encodeStateAsUpdate(text)
	const clients = workers.map(socket)
	for (const [i, worker] of workers.entries()) {
		await worker.sync(clients[i], page, old, 42)
		const scope = ['', '@t/acme/', '@t/globex/', ''][i]
		await worker.persist(page).load(scope + topic(old))
		await worker.persist(page).store(scope + topic(old), bytes)
		assert.equal(await redis.expiretime(snapshot), deadline)
	}
	await redis.multi().pexpire(generation, 1).pexpire(snapshot, 1).exec()
	await delay(5)
	await Promise.all(workers.map(worker => worker.refresh()))
	const current = await redis.get(generation)
	assert.notEqual(current, old)
	assert.ok(current)
	for (const [i, worker] of workers.entries()) {
		assert.deepEqual(clients[i].events.map(event => [event.event, event.data.generation]), [['reset', current]])
		assert.equal(worker.guard(page, old), false)
		await worker.persist(page).store(topic(old), bytes)
		assert.equal(await redis.exists(snapshot), 0)
		await assert.rejects(worker.sync(socket(), page, old, 2), { code: 'UNAVAILABLE' })
		worker.release(clients[i], page, old, 42)
		await worker.sync(clients[i], page, current, 43)
		assert.equal(await worker.persist(page).load(topic(current)), null)
	}
})

test('crossing the threshold retires only that document and fences stale writes and delayed relays', async t => {
	const { workers: [a, b], redis, generation, snapshot } = setup(t)
	const old = await a.generation(page)
	const untouched = await a.generation(editor)
	const ws = socket()
	const peer = socket()
	await a.sync(ws, page, old, 1)
	await b.sync(peer, page, old, 2)
	await a.persist(page).load(topic(old))
	await b.persist(page).load('@t/acme/' + topic(old))
	const relays = []
	const bridge = a.coordinate({ relayUpdate(...args) { relays.push(args) }, onMessage() {} })
	bridge.onMessage({ onUpdate() {} })
	const doc = new Y.Doc()
	doc.on('update', bytes => {
		assert.ok(bytes.length <= DEMO_DOCUMENT_LIMITS.maxUpdateBytes)
		bridge.relayUpdate('board', topic(old), bytes)
	})
	for (let i = 0; i < 80 && Y.encodeStateAsUpdate(doc).length < DOCUMENT_RESET_BYTES; i++) {
		doc.getMap('other').set(String(i), 'x'.repeat(8000))
	}
	assert.ok(Y.encodeStateAsUpdate(doc).length < DEMO_DOCUMENT_LIMITS.maxDocumentBytes)
	await a.refresh()
	await b.refresh()
	const current = await redis.get(generation)
	assert.notEqual(current, old)
	assert.equal(await b.generation(editor), untouched)
	assert.equal(peer.events.at(-1)?.event, 'reset')
	a.release(ws, page, old, 1)
	await a.sync(ws, page, current, 3)
	const fresh = new Y.Doc()
	fresh.getMap('cards').set('next', { title: 'After reset' })
	const saved = Y.encodeStateAsUpdate(fresh)
	await a.persist(page).store(topic(current), saved)
	await b.persist(page).store(topic(old), Y.encodeStateAsUpdate(doc))
	bridge.relayUpdate(...relays[0])
	assert.deepEqual(await redis.getBuffer(snapshot), Buffer.from(saved))
	b.release(peer, page, old, 2)
	await b.sync(peer, page, current, 4)
	const reader = new Y.Doc()
	Y.applyUpdate(reader, await b.persist(page).load(topic(current)))
	assert.equal(reader.getMap('cards').get('next').title, 'After reset')
	assert.equal(reader.getMap('other').size, 0)
})

test('ordinary edits fit a day at one new visitor per minute, then Kanban resets before refusal', async t => {
	const { workers: [worker], redis, generation } = setup(t)
	const id = await worker.generation(page)
	await worker.sync(socket(), page, id, 1)
	const bridge = worker.coordinate({ relayUpdate() {}, onMessage() {} })
	bridge.onMessage({ onUpdate() {} })
	const board = new Y.Doc()
	const cards = board.getMap('cards')
	const todo = board.getArray('order-todo')
	const doing = board.getArray('order-doing')
	const done = board.getArray('order-done')
	const document = new Y.Doc()
	const body = document.getText('body')
	const actions = document.getMap('actions')
	function cycle(n) {
		board.clientID = 0x80000000 + n
		const key = randomUUID()
		const record = { color: '#123456', title: 'Move a card between columns' }
		board.transact(() => { cards.set(key, record); todo.push([key]) })
		board.transact(() => { todo.delete(0); doing.push([key]) })
		cards.set(key, { ...record, title: 'The card has a new title' })
		board.transact(() => { doing.delete(0); done.push([key]) })
		if (n % 4) board.transact(() => { done.delete(done.length - 1); cards.delete(key) })
		if (n <= 1440) {
			document.clientID = 0x80000000 + n
			body.insert(0, 'a'.repeat(200))
			document.transact(() => { body.delete(0, 200); actions.set('clear', randomUUID()) })
		}
	}
	// Seed retained history in two transactions, then send individual
	// edits at the boundary. Deleting a card later can shrink the state.
	board.transact(() => document.transact(() => {
		for (let n = 1; n <= 1440; n++) cycle(n)
	}))
	const sizes = [board, document].map(doc => Y.encodeStateAsUpdate(doc).byteLength)
	t.diagnostic('Day at 1440 visitors, bytes for Kanban and editor ' + sizes.join(', '))
	assert.ok(sizes.every(size => size < DOCUMENT_RESET_BYTES))
	board.transact(() => {
		for (let n = 1441; n <= 3996; n++) cycle(n)
	})
	await worker.persist(page).store(topic(id), Y.encodeStateAsUpdate(board))
	assert.equal(worker.guard(page, id), true)
	let size = 0
	board.on('update', bytes => {
		if (!worker.guard(page, id)) return
		assert.ok(bytes.length <= DEMO_DOCUMENT_LIMITS.maxUpdateBytes)
		bridge.relayUpdate('board', topic(id), bytes)
		const retained = Y.encodeStateAsUpdate(board).byteLength
		if (!worker.guard(page, id)) size = retained
		else assert.ok(retained < DOCUMENT_RESET_BYTES)
	})
	for (let n = 3997; n <= 4000 && !size; n++) cycle(n)
	t.diagnostic('Kanban reset at ' + size + ' bytes')
	assert.ok(size >= DOCUMENT_RESET_BYTES && size < DEMO_DOCUMENT_LIMITS.maxDocumentBytes)
	await worker.refresh()
	assert.notEqual(await redis.get(generation), id)
})

test('pending updates count even when the visible board is empty', async t => {
	const { workers: [worker], redis, generation } = setup(t)
	const id = await worker.generation(page)
	await worker.sync(socket(), page, id, 1)
	await worker.persist(page).load(topic(id))
	const bridge = worker.coordinate({ relayUpdate() {}, onMessage() {} })
	bridge.onMessage({ onUpdate() {} })
	const pending = new Y.Doc()
	for (let n = 0; n < 40 && worker.guard(page, id); n++) {
		const client = new Y.Doc()
		client.getMap('unused').set('first', 1)
		client.on('update', bytes => {
			Y.applyUpdate(pending, bytes)
			bridge.relayUpdate('board', topic(id), bytes)
		})
		client.getMap('unused').set(String(n), 'x'.repeat(7900))
	}
	assert.equal(pending.getMap('unused').size, 0)
	assert.ok(Y.encodeStateAsUpdate(pending).length < DOCUMENT_RESET_BYTES)
	await worker.refresh()
	assert.notEqual(await redis.get(generation), id)
})

test('oversized snapshots from an older deployment retire before the first sync', async t => {
	const { workers: [worker], redis, snapshot } = setup(t)
	await redis.set(snapshot, Buffer.alloc(DEMO_DOCUMENT_LIMITS.maxDocumentBytes + 1))
	const id = await worker.generation(page)
	await worker.sync(socket(), page, id, 1)
	assert.equal(await worker.persist(page).load(topic(id)), null)
	assert.equal(await redis.exists(snapshot), 0)
})
