import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { DEMO_TENANTS, publishToEveryScope } from '../../src/lib/server/tenants.js'

// Evaluate the real module with its imports replaced. The store's scripts
// run against real Redis in test/redis/todos-store.test.js; here they
// record what the handlers ask of them.
async function todosModule({ addOutcome = 'OK', toggled = null, removed = null, purged = [], remaining = 0 } = {}) {
	const calls = { store: [], direct: [], published: [], metrics: [] }
	class LiveError extends Error { constructor(code, message) { super(message); this.code = code } }
	const store = {
		add: async (todo) => { calls.store.push(['add', todo.id]); return addOutcome },
		toggle: async (id) => { calls.store.push(['toggle', id]); return toggled },
		remove: async (id) => { calls.store.push(['remove', id]); return removed },
		purge: async () => { calls.store.push(['purge']); return { removed: purged, remaining } }
	}
	// Direct hash commands only exist so that a handler bypassing the store
	// still runs and fails on its outcome rather than here.
	const record = (name, reply) => async (...args) => { calls.direct.push(name); return reply }
	const redis = {
		redis: {
			hlen: record('hlen', 0), hset: record('hset', 1), hdel: record('hdel', 1), del: record('del', 1),
			hget: record('hget', JSON.stringify({ id: 'resurrected', text: 'x', done: false })),
			hvals: record('hvals', [])
		}
	}
	const deps = {
		metrics: { counter(name) { return { inc: (_labels, count = 1) => calls.metrics.push([name, count]) } } },
		live: Object.assign((handler) => handler, { stream: (_topic, loader) => loader }),
		LiveError,
		TOPICS: { demoTodos: 'todos', demoTodosReset: 'reset' },
		redis,
		createTodosStore: () => store,
		DEMO_TENANTS,
		publishToEveryScope,
		FORCED_FAIL_DELAY_MS: 0
	}
	let source = readFileSync(new URL('../../src/live/demos/todos-rollback.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter((node) => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = `todosTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	let module
	try {
		module = await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${source}`).toString('base64'))
	} finally { delete globalThis[key] }
	const ctx = { publish: (topic, event, data) => calls.published.push([topic, event, data]), tenant: () => ({ publish() {} }) }
	return { module, calls, ctx }
}

test('an add the store finds over the cap is refused and announces nothing', async () => {
	const { module, calls, ctx } = await todosModule({ addOutcome: 'FULL' })
	await assert.rejects(module.addTodo(ctx, { id: 'todo-1', text: 'buy milk' }), { code: 'FULL' })
	assert.deepEqual(calls.store, [['add', 'todo-1']])
	assert.deepEqual(calls.metrics, [['demo_todos_capacity_refusals_total', 1]])
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published, [])
})

test('an admitted add is announced once', async () => {
	const { module, calls, ctx } = await todosModule()
	const todo = await module.addTodo(ctx, { id: 'todo-1', text: ' buy milk ' })
	assert.equal(todo.text, 'buy milk')
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published.map(([topic, event, data]) => [topic, event, data.id]), [['todos', 'created', 'todo-1']])
})

test('toggling or removing a todo the store no longer has is NOT_FOUND and writes nothing', async () => {
	for (const handler of ['toggleTodo', 'removeTodo']) {
		const { module, calls, ctx } = await todosModule()
		await assert.rejects(module[handler](ctx, { id: 'gone' }), { code: 'NOT_FOUND' })
		assert.deepEqual(calls.direct, [])
		assert.deepEqual(calls.published, [])
	}
})

test('toggle and remove announce what the store returned', async () => {
	const toggled = { id: 'todo-1', text: 'x', done: true, ts: 1 }
	const t = await todosModule({ toggled })
	assert.deepEqual(await t.module.toggleTodo(t.ctx, { id: 'todo-1' }), toggled)
	assert.deepEqual(t.calls.published, [['todos', 'updated', toggled]])
	const r = await todosModule({ removed: toggled })
	assert.deepEqual(await r.module.removeTodo(r.ctx, { id: 'todo-1' }), toggled)
	assert.deepEqual(r.calls.published, [['todos', 'deleted', toggled]])
})

test('purge announces exactly what the store removed', async () => {
	const purged = [{ id: 'a' }, { id: 'b' }]
	const { module, calls, ctx } = await todosModule({ purged })
	assert.deepEqual(await module.purge(ctx), { todos: 2 })
	assert.deepEqual(calls.direct, [])
	assert.deepEqual(calls.published.map(([, event, data]) => [event, data.id]), [['deleted', 'a'], ['deleted', 'b']])
})

test('adding a duplicate ID leaves the existing item alone and publishes nothing', async () => {
	const { module, calls, ctx } = await todosModule({ addOutcome: 'EXISTS' })
	await assert.rejects(module.addTodo(ctx, { id: 'existing', text: 'different' }), { code: 'CONFLICT' })
	assert.deepEqual(calls.published, [])
	assert.deepEqual(calls.metrics, [])
})

test('purge continues publishing after a delivery failure and exposes the result', async () => {
	const { module, calls } = await todosModule({ purged: [{ id: 'a' }, { id: 'b' }], remaining: 2 })
	const attempts = []
	const ctx = {
		user: { name: 'Public visitor' },
		async publish(_topic, _event, item) {
			if (_topic === 'reset') { attempts.push(['reset', item.name]); return }
			attempts.push(['public', item.id])
			if (item.id === 'a') throw Error('injected delivery failure')
		},
		tenant: id => ({ publish: (topic, _event, item) => attempts.push([id, topic === 'reset' ? item.name : item.id]) })
	}
	assert.deepEqual(await module.clearAll(ctx), { cleared: 2, remaining: 2, failedAnnouncements: 1 })
	assert.deepEqual(attempts, [['public', 'a'], ['acme', 'a'], ['globex', 'a'], ['public', 'b'], ['acme', 'b'], ['globex', 'b'],
		['reset', 'Public visitor'], ['acme', 'Public visitor'], ['globex', 'Public visitor']])
	assert.deepEqual(calls.metrics, [['demo_todos_purged_rows_total', 2], ['demo_todos_deletion_publish_failures_total', 1]])
})
