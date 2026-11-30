// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/todos-rollback - optimistic mutate with concurrent-failure rollback.
 *
 * The pitch: rapid mutates apply optimistically and roll back independently
 * when the server says no. With `forceFail` flipped on, every add / toggle /
 * remove rejects with `LiveError('FORCED', ...)`; each optimistic placeholder
 * disappears cleanly with no phantom traces, even when several are in flight.
 *
 * Mechanism:
 * - `rpc.createOptimistic(store, [args], change)` from realtime ties the
 *   optimistic UI update to the RPC call. On reject, the change rolls back.
 * - The client supplies the todo's `id` (UUID), so the server's confirming
 *   `created` event matches the placeholder by key (crud merge).
 * - `forceFail` is a per-call flag, NOT server-side state. Each user's tab
 *   has its own toggle; concurrent users don't fight over it.
 *
 * Storage: cluster-shared Redis HASH keyed by todo id. A todo added on one
 * replica is visible to subscribers on every replica (via the HSET + cluster
 * pub/sub fan-out of the 'created' event). Every write is one script in
 * $lib/server/todos-store, so the 200-todo cap holds across replicas and a
 * toggle cannot bring back a todo that was just removed.
 */

import { live, LiveError } from 'svelte-realtime/server'
import { TOPICS } from '$lib/server/topics'
import { redis } from '$lib/server/redis'
import { createTodosStore } from '$lib/server/todos-store'
import { FORCED_FAIL_DELAY_MS } from './todos-rollback.shared.js'

const TODOS_KEY = 'demos:todos'

let store = null
function todos() {
	store ??= createTodosStore(redis.redis, TODOS_KEY)
	return store
}

/**
 * How long a forced rejection is held before it throws.
 *
 * The page's own script is "watch the placeholder appear, then disappear", and
 * an immediate throw makes that a single fast round trip - on a local
 * connection, tens of milliseconds. The visitor sees a toast and an unchanged
 * list, and the demo's central observable, an optimistic row rolling back
 * independently of its neighbours, is never actually observed. This is the
 * artificial half of an artificial failure, so slowing it costs nothing real
 * and is the only thing that makes the arc perceivable.
 */

async function forcedRejection() {
	await new Promise((resolve) => setTimeout(resolve, FORCED_FAIL_DELAY_MS))
	throw new LiveError('FORCED', 'Force-fail is on')
}

async function listTodos() {
	const raws = await redis.redis.hvals(TODOS_KEY)
	const out = []
	for (const raw of raws) {
		try { out.push(JSON.parse(raw)) } catch { /* skip corrupt */ }
	}
	return out
}

export const todosStream = live.stream(TOPICS.demoTodos, async () => listTodos(), {
	merge: 'crud',
	key: 'id'
})

export const addTodo = live(async (ctx, { id, text, forceFail }) => {
	if (forceFail) await forcedRejection()
	const trimmed = String(text ?? '').trim().slice(0, 200)
	if (!trimmed) throw new LiveError('VALIDATION', 'Todo text required')
	if (typeof id !== 'string' || id.length < 1 || id.length > 64) {
		throw new LiveError('VALIDATION', 'Invalid id')
	}
	const todo = { id, text: trimmed, done: false, ts: Date.now() }
	if (await todos().add(todo) === 'FULL') throw new LiveError('FULL', 'Todos list full')
	ctx.publish(TOPICS.demoTodos, 'created', todo)
	return todo
})

export const toggleTodo = live(async (ctx, { id, forceFail }) => {
	if (forceFail) await forcedRejection()
	const todo = typeof id === 'string' ? await todos().toggle(id) : null
	if (!todo) throw new LiveError('NOT_FOUND', 'Todo not found')
	ctx.publish(TOPICS.demoTodos, 'updated', todo)
	return todo
})

export const removeTodo = live(async (ctx, { id, forceFail }) => {
	if (forceFail) await forcedRejection()
	const todo = typeof id === 'string' ? await todos().remove(id) : null
	if (!todo) throw new LiveError('NOT_FOUND', 'Todo not found')
	ctx.publish(TOPICS.demoTodos, 'deleted', todo)
	return todo
})

/**
 * Wipe the todos hash. The read and the delete are one script, so a
 * 'deleted' goes out for exactly the todos that were removed: an add
 * racing the purge is either removed and announced, or stays.
 */
export async function purge(ctx) {
	const removed = await todos().purge()
	for (const todo of removed) ctx.publish(TOPICS.demoTodos, 'deleted', todo)
	return { todos: removed.length }
}

export const clearAll = live(async (ctx) => {
	const result = await purge(ctx)
	return { cleared: result.todos }
})
