import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import * as Y from 'yjs'
import { createDemoDocuments } from '../../src/lib/server/demo-documents.js'
import { DEMO_DOCUMENT_LIMITS, DOCUMENT_RESET_BYTES, DOCUMENT_SYNC_RESET_BYTES } from '../../src/lib/server/document-limits.js'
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

test('a snapshot rewritten during rollback cannot outlive an existing generation', async t => {
	const { workers: [a, b], redis, generation, snapshot } = setup(t)
	const id = await a.generation(page)
	const deadline = await redis.pexpiretime(generation)
	const board = new Y.Doc()
	board.getMap('cards').set('first', { title: 'After rollback' })
	const bytes = Y.encodeStateAsUpdate(board)
	await redis.set(snapshot, Buffer.from(bytes), 'PXAT', deadline + 60_000)
	assert.ok(await redis.pexpiretime(snapshot) > deadline)
	assert.equal(await b.generation(page), id)
	assert.equal(await redis.pexpiretime(snapshot), deadline)
	assert.deepEqual(await redis.getBuffer(snapshot), Buffer.from(bytes))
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

test('one active visitor a minute across the two demos fits a day including reconnect uploads', async t => {
	const { workers: [worker, peer], redis, snapshot } = setup(t)
	const boardId = await worker.generation(page)
	const editorId = await worker.generation(editor)
	const boardTopic = topic(boardId)
	const editorTopic = TOPICS.demoCollabDoc + ':' + editorId
	await worker.refresh()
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
		document.clientID = 0x80000000 + n
		body.insert(0, 'a'.repeat(200))
		document.transact(() => { body.delete(0, 200); actions.set('clear', randomUUID()) })
	}
	// Alternate between pages, with a different Yjs client on every visit.
	board.transact(() => document.transact(() => {
		for (let n = 1; n <= 720; n++) cycle(n)
	}))
	const demos = [[page, boardId, boardTopic, board], [editor, editorId, editorTopic, document]]
	for (const [slug, id, name, doc] of demos) {
		const full = Y.encodeStateAsUpdate(doc)
		assert.ok(full.length < DOCUMENT_RESET_BYTES)
		await worker.persist(slug).store(name, full)
		await peer.sync(socket(), slug, id, 1)
		const fresh = new Y.Doc()
		Y.applyUpdate(fresh, await peer.persist(slug).load(name))
		// Mirror the channel's upload after it applies the server's reply.
		const sv = Y.encodeStateVector(doc)
		const upload = Y.encodeStateAsUpdate(fresh, sv)
		t.diagnostic(slug + ' at 720 visitors, retained ' + full.length + ', sync upload ' + upload.length)
		assert.ok(upload.length < DOCUMENT_SYNC_RESET_BYTES)
		if (slug === editor) fresh.getText('body').insert(0, 'b'.repeat(200))
		else fresh.getMap('cards').set(randomUUID(), { title: 'New card', color: '#123456' })
		assert.ok(Y.encodeStateAsUpdate(fresh, sv).length < DEMO_DOCUMENT_LIMITS.maxUpdateBytes)
		doc.on('update', bytes => {
			assert.ok(bytes.length <= DEMO_DOCUMENT_LIMITS.maxUpdateBytes)
			if (worker.guard(slug, id)) bridge.relayUpdate(slug, name, bytes)
		})
	}
	// At twice the load, both delete sets alone exceed the update cap.
	// Check the reset boundary on the same incremental edits as visitors.
	const resets = new Set()
	for (let n = 721; n <= 1440; n++) {
		cycle(n)
		if (resets.size === demos.length) continue
		await worker.refresh()
		for (const [slug, id, , doc] of demos) {
			if (resets.has(slug)) continue
			const upload = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(doc))
			assert.equal(worker.guard(slug, id), upload.length < DOCUMENT_SYNC_RESET_BYTES)
			if (!worker.guard(slug, id)) {
				t.diagnostic(slug + ' reset after ' + n + ' visitors, sync upload ' + upload.length)
				assert.ok(upload.length <= DEMO_DOCUMENT_LIMITS.maxUpdateBytes)
				assert.notEqual(await worker.generation(slug), id)
				resets.add(slug)
			}
		}
	}
	assert.equal(resets.size, demos.length)
	for (const doc of [board, document]) {
		assert.ok(Y.encodeStateAsUpdate(doc).length < DOCUMENT_RESET_BYTES)
		assert.ok(Y.encodeStateAsUpdate(doc, Y.encodeStateVector(doc)).length > DEMO_DOCUMENT_LIMITS.maxUpdateBytes)
	}
	// A pre-upgrade snapshot that fits the retained cap can already loop
	// on every fresh join. The first cold load must discard it too.
	const old = await peer.generation(page)
	await redis.set(snapshot, Buffer.from(Y.encodeStateAsUpdate(board)))
	await peer.sync(socket(), page, old, 2)
	assert.equal(await peer.persist(page).load(topic(old)), null)
	await peer.refresh()
	const fresh = await peer.generation(page)
	assert.notEqual(fresh, old)
	assert.equal(await redis.exists(snapshot), 0)
	const clean = new Y.Doc()
	clean.getMap('cards').set('next', { title: 'After reset' })
	await peer.persist(page).store(topic(fresh), Y.encodeStateAsUpdate(clean))
	await worker.sync(socket(), page, fresh, 3)
	assert.deepEqual(await worker.persist(page).load(topic(fresh)), Y.encodeStateAsUpdate(clean))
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
