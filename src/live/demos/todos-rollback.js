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
 * pub/sub fan-out of the 'created' event). In $lib/server/todos-store, add and
 * purge run as single Redis scripts (enforcing the 200-todo cap across
 * replicas), while toggle and remove read the row in JavaScript and commit
 * through a compare-and-swap script so a toggle cannot bring back a todo that
 * was just removed.
 */

import { live, LiveError, publish } from 'svelte-realtime/server'
import { TOPICS } from '$lib/server/topics'
import { metrics } from '$lib/server/metrics'
import { redis } from '$lib/server/redis'
import { createTodosStore } from '$lib/server/todos-store'
import { DEMO_TENANTS, publishToEveryScope } from '$lib/server/tenants'
import { FORCED_FAIL_DELAY_MS } from './todos-rollback.shared.js'

const full = metrics.counter('demo_todos_capacity_refusals_total', 'New todos refused at capacity.')
const purged = metrics.counter('demo_todos_purged_rows_total', 'Rows removed by todo purges.')
const missed = metrics.counter('demo_todos_deletion_publish_failures_total', 'Todo deletion notices that could not be published.')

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

export const todosStream = live.stream(TOPICS.demoTodos, () => todos().list(), {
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
	const result = await todos().add(todo)
	if (result === 'FULL') {
		full.inc()
		throw new LiveError('FULL', 'Todos list full')
	}
	if (result === 'EXISTS') throw new LiveError('CONFLICT', 'Todo id already exists')
	publishToEveryScope(ctx, TOPICS.demoTodos, 'created', todo)
	return todo
})

export const toggleTodo = live(async (ctx, { id, forceFail }) => {
	if (forceFail) await forcedRejection()
	const todo = typeof id === 'string' ? await todos().toggle(id) : null
	if (todo === false) throw new LiveError('CONFLICT', 'Todo changed. Try again.')
	if (!todo) throw new LiveError('NOT_FOUND', 'Todo not found')
	publishToEveryScope(ctx, TOPICS.demoTodos, 'updated', todo)
	return todo
})

export const removeTodo = live(async (ctx, { id, forceFail }) => {
	if (forceFail) await forcedRejection()
	const todo = typeof id === 'string' ? await todos().remove(id) : null
	if (todo === false) throw new LiveError('CONFLICT', 'Todo changed. Try again.')
	if (!todo) throw new LiveError('NOT_FOUND', 'Todo not found')
	publishToEveryScope(ctx, TOPICS.demoTodos, 'deleted', todo)
	return todo
})

/** Clear one bounded batch, including rows left by older versions. */
async function clearBatch(ctx) {
	const { removed, remaining } = await todos().purge()
	let failures = 0
	if (removed.length) {
		// Attempt every scope even if one publisher fails. The result counts
		// each affected row once, including asynchronous publication failures.
		const sendHere = ctx.publish.bind(ctx)
		const publishers = [ctx.tenantId == null ? sendHere : publish]
		for (const id of DEMO_TENANTS) {
			const tenant = ctx.tenant(id)
			publishers.push(id === ctx.tenantId ? sendHere : tenant.publish.bind(tenant))
		}
		for (const todo of removed) {
			const outcomes = await Promise.allSettled(publishers.map(async send => send(TOPICS.demoTodos, 'deleted', todo)))
			if (outcomes.some(outcome => outcome.status === 'rejected')) failures++
		}
		purged.inc({}, removed.length)
	}
	if (failures) missed.inc({}, failures)
	return { cleared: removed.length, remaining, failedAnnouncements: failures }
}

// Keep the row count in the shared purge summary's existing shape.
export async function purge(ctx) {
	const { cleared } = await clearBatch(ctx)
	return { todos: cleared }
}

export const clearAll = live(async (ctx) => {
	const result = await clearBatch(ctx)
	if (result.cleared > 0) publishToEveryScope(ctx, TOPICS.demoTodosReset, 'set', { name: ctx.user.name })
	return result
})

export const resetNotice = live.stream(TOPICS.demoTodosReset, () => null, { merge: 'set' })
