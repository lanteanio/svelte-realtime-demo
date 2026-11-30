import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { TODOS_LIMITS, createTodosStore } from '../../src/lib/server/todos-store.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
// Two connections stand in for two replicas sharing one Redis.
const replicaA = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const replicaB = createRedisClient({ url: process.env.REDIS_TEST_URL }).redis
const keys = []
after(async () => {
	if (keys.length) await replicaA.del(...keys)
	await Promise.all([replicaA.quit(), replicaB.quit()])
})

function stores() {
	const key = `todos-test:${randomUUID()}`
	keys.push(key)
	return { key, a: createTodosStore(replicaA, key), b: createTodosStore(replicaB, key) }
}

const todo = (id, text = 'task') => ({ id, text, done: false, ts: Date.now() })

test('concurrent unique adds on two replicas cannot exceed the cap', async () => {
	const { key, a, b } = stores()
	const outcomes = await Promise.all(Array.from({ length: 250 }, (_, i) => (i % 2 ? a : b).add(todo(`t-${i}`))))
	assert.equal(outcomes.filter((outcome) => outcome === 'OK').length, TODOS_LIMITS.todos)
	assert.equal(outcomes.filter((outcome) => outcome === 'FULL').length, 250 - TODOS_LIMITS.todos)
	assert.equal(await replicaA.hlen(key), TODOS_LIMITS.todos)
	const original = JSON.parse(await replicaA.hget(key, 't-0'))
	assert.equal(await a.add(todo('t-0', 'renamed')), 'EXISTS')
	assert.deepEqual(JSON.parse(await replicaA.hget(key, 't-0')), original)
	assert.equal(await replicaA.hlen(key), TODOS_LIMITS.todos)
})

test('a toggle racing a remove never brings the todo back', async () => {
	const { key, a, b } = stores()
	for (let round = 0; round < 50; round++) {
		const id = `race-${round}`
		const original = todo(id)
		await a.add(original)
		const [toggled, removed] = await Promise.all([a.toggle(id), b.remove(id)])
		assert.deepEqual(removed, { ...original, done: toggled !== null })
		assert.equal(await replicaA.hexists(key, id), 0, `round ${round}: toggle ${toggled ? 'ran first' : 'found nothing'}`)
	}
	assert.equal(await a.toggle('never-added'), null)
	assert.equal(await replicaA.hexists(key, 'never-added'), 0)
})

test('toggle flips done and keeps the rest of the todo', async () => {
	const { a } = stores()
	const original = todo('keep', 'café / "quoted"')
	await a.add(original)
	assert.deepEqual(await a.toggle('keep'), { ...original, done: true })
	assert.deepEqual(await a.toggle('keep'), original)
})

test('purge returns exactly what it removed, with adds racing it', async () => {
	const { key, a, b } = stores()
	for (let i = 0; i < 50; i++) await a.add(todo(`before-${i}`))
	const racing = Array.from({ length: 50 }, (_, i) => b.add(todo(`racing-${i}`)))
	const [{ removed }] = await Promise.all([a.purge(), ...racing])
	const remaining = Object.keys(await replicaA.hgetall(key))
	const ids = [...removed.map((item) => item.id), ...remaining]
	assert.equal(ids.length, 100)
	assert.equal(new Set(ids).size, 100, 'every todo was either purged and returned, or survived')
	assert.equal(await a.remove(removed[0].id), null)
})

test('existing JS-serialized Unicode rows toggle without altering unrelated text or IDs', async () => {
	const { key, a, b } = stores()
	const original = todo('legacy-' + String.fromCharCode(0xdc00), 'a'.repeat(199) + String.fromCharCode(0xd83d))
	await replicaA.hset(key, original.id, JSON.stringify(original))
	assert.equal(await a.add({ ...original, text: 'different' }), 'EXISTS')
	assert.equal(await b.toggle(original.id.toWellFormed()), null)
	assert.equal(await b.remove(original.id.toWellFormed()), null)
	assert.deepEqual(await b.toggle(original.id), { ...original, done: true })
	assert.deepEqual(await b.remove(original.id), { ...original, done: true })
	assert.equal(await a.remove(original.id), null)
})

test('cleanup of legacy oversized hashes and malformed values returns bounded, complete batches', async () => {
	const { key, a, b } = stores()
	const ids = Array.from({ length: TODOS_LIMITS.todos + 11 }, (_, i) => 'existing-' + i)
	for (const id of ids) await replicaA.hset(key, id, JSON.stringify(todo(id)))
	await replicaA.hset(key, 'corrupt', 'invalid')
	const visible = await a.list()
	assert.ok(visible.length >= TODOS_LIMITS.todos - 1 && visible.length <= TODOS_LIMITS.todos)
	assert.equal(new Set(visible.map(row => row.id)).size, visible.length)
	assert.ok(visible.every(row => ids.includes(row.id)))
	const first = await a.purge()
	assert.equal(first.removed.length, TODOS_LIMITS.todos)
	assert.equal(first.remaining, 12)
	assert.equal(await b.add(todo('later')), 'OK')
	const second = await b.purge()
	assert.equal(second.remaining, 0)
	assert.deepEqual([...first.removed, ...second.removed].map(row => row.id).sort(), [...ids, 'corrupt', 'later'].sort())
	assert.deepEqual(await a.list(), [])
	await replicaA.hset(key, 'broken', 'invalid')
	assert.deepEqual(await a.remove('broken'), { id: 'broken' })
})
