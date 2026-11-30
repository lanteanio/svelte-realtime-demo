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
	// Re-adding an id that is already there replaces it without needing room.
	assert.equal(await a.add(todo('t-0', 'renamed')), 'OK')
	assert.equal(await replicaA.hlen(key), TODOS_LIMITS.todos)
})

test('a toggle racing a remove never brings the todo back', async () => {
	const { key, a, b } = stores()
	for (let round = 0; round < 50; round++) {
		const id = `race-${round}`
		await a.add(todo(id))
		const [toggled, removed] = await Promise.all([a.toggle(id), b.remove(id)])
		assert.notEqual(removed, null)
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
	const [removed] = await Promise.all([a.purge(), ...racing])
	const remaining = Object.keys(await replicaA.hgetall(key))
	const ids = [...removed.map((item) => item.id), ...remaining]
	assert.equal(ids.length, 100)
	assert.equal(new Set(ids).size, 100, 'every todo was either purged and returned, or survived')
	assert.equal(await a.remove(removed[0].id), null)
})
