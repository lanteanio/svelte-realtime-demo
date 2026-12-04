/**
 * Postgres-backed task runner wiring for /demos/jobs.
 *
 * Three extensions primitives compose here:
 *
 *  - createPgClient  : the runner needs a PgClient (Pool + query
 *                      shorthand + lifecycle). It wraps db.js's shared
 *                      process-wide Pool, so the worker has one explicit
 *                      PostgreSQL connection budget and one shutdown owner.
 *
 *  - createTaskRunner: the durable task framework. Its tables are created
 *                      by the versioned pre-deploy migration; runtime DDL is
 *                      disabled. The runner owns
 *                      internal dispatch + recovery + cleanup sweeps.
 *                      Demo time scales (fenceTtl 10s, heartbeat 1.5s,
 *                      recovery 2s, dispatch 1s) so force-takeover and
 *                      retry flows are visible inside an e2e test run.
 *
 *  - createRedisFence: optional second source of truth for fence
 *                      validity. `tasks.takeover(taskId)` uses
 *                      both: expires the Postgres fence AND releases
 *                      the Redis mirror so the in-flight handler aborts
 *                      on the very next heartbeat tick.
 *
 * The runner depends on env.DATABASE_URL; Redis is optional and only enables
 * the second fence source. Without PostgreSQL, `tasks` stays null and the demo
 * page gracefully shows a "Postgres required" placeholder.
 *
 * The runner and the idempotency store exist only while the job tables match
 * what the installed extension expects (src/lib/server/task-schema.js). On a
 * difference `tasks` is null, the demo answers unavailable, and the rest of
 * the site keeps serving. Erasure still queries PostgreSQL directly while the
 * runner is stopped and fails closed only when PostgreSQL cannot service it.
 *
 * Runtime init registers `simulate-work` before any RPC is accepted. The
 * handler honors AbortSignal so a heartbeat-detected fence loss bails
 * immediately.
 */

import { createPgClient } from 'svelte-adapter-uws-extensions/postgres'
import { createTaskRunner } from 'svelte-adapter-uws-extensions/postgres/tasks'
import { createIdempotencyStore } from 'svelte-adapter-uws-extensions/postgres/idempotency'
import { createRedisFence } from 'svelte-adapter-uws-extensions/redis/fence'
import { env } from '$env/dynamic/private'
import { databasePool } from '$lib/server/db'
import { redis } from '$lib/server/redis'
import { metrics } from '$lib/server/metrics'
import {
	TASKS_IDEMPOTENCY_TABLE,
	TASKS_RECEIPTS_TABLE,
	TASKS_TABLE,
	createTaskSchemaWatch,
	purgeIdempotencyDirect,
	purgeTaskIdentityDirect,
	validateTaskSchema
} from '$lib/server/task-schema'

export { TASKS_IDEMPOTENCY_TABLE, TASKS_RECEIPTS_TABLE, TASKS_TABLE }

/**
 * PgClient for the demo. Null if DATABASE_URL is empty - the demo
 * page detects this and renders a "Postgres required" panel.
 */
export let pgClient = null
export let tasks = null
export let taskFenceEnabled = false
let idempotency = null
let activationPromise = null
let schemaWatch = null

// The forget composer in hooks.ws.js captures this object once at init, while
// the store behind it is created and destroyed with the runner. When the runner
// is stopped (for example on a schema-ahead rollback), fall back to direct
// PostgreSQL erasure through pgClient and fail closed if storage is unreachable.
const idempotencyForget = {
	async purgeUser(tenantId, userId) {
		if (!env.DATABASE_URL) return 0
		if (typeof userId !== 'string' || userId.length === 0) return 0
		if (idempotency) return idempotency.purgeUser(tenantId, userId)
		if (!pgClient) throw new Error('Job idempotency storage is unavailable')
		return purgeIdempotencyDirect(pgClient, tenantId ?? null, userId)
	}
}

/**
 * Demo task handler. Sleeps in 200ms ticks so an aborted fence (force-
 * takeover) bails within one tick instead of the full configured
 * duration. The mode parameter controls deterministic outcomes:
 *
 *   succeed     : always commit
 *   fail-once   : throw on attempt 1, commit on retry (with retry policy)
 *   fail-always : throw every attempt - exhausts retries, lands `failed`
 *
 * Returns a small JSON result so the page can render "what came back."
 */
async function simulateWork(ctx) {
	const input = ctx.input ?? {}
	const durationMs = Math.max(200, Math.min(30_000, Number(input.durationMs) || 1000))
	const mode = input.mode === 'fail-once' || input.mode === 'fail-always' ? input.mode : 'succeed'
	const tick = 200
	const ticks = Math.ceil(durationMs / tick)
	for (let i = 0; i < ticks; i++) {
		if (ctx.signal.aborted) {
			throw new Error('aborted (fence lost)')
		}
		await new Promise((r) => setTimeout(r, tick))
	}
	if (mode === 'fail-once' && ctx.attempt === 1) {
		throw new Error('intentional first-attempt failure')
	}
	if (mode === 'fail-always') {
		throw new Error('intentional always-fail')
	}
	return {
		ok: true,
		mode,
		durationMs,
		attempt: ctx.attempt,
		finishedAt: Date.now()
	}
}

function startTasks() {
	if (tasks) return
	const fence = env.REDIS_URL ? createRedisFence(redis) : null
	idempotency = createIdempotencyStore(pgClient, {
		table: TASKS_IDEMPOTENCY_TABLE,
		autoMigrate: false,
		ttl: 60 * 60,
		cleanupInterval: 5 * 60 * 1000
	})

	// Time scales tuned for the demo: fence loss + recovery happen within
	// seconds so force-takeover is visible.
	tasks = createTaskRunner(pgClient, {
		table: TASKS_TABLE,
		forgetIdentity: input => input?.owner ?? null,
		autoMigrate: false,
		idempotency,
		fence,
		fenceTtl: 10,
		heartbeatInterval: 1500,
		recoveryInterval: 2000,
		recoveryBatchSize: 5,
		dispatchInterval: 1000,
		dispatchBatchSize: 5,
		cleanupInterval: 5 * 60 * 1000,
		rowTtl: 10 * 60,
		metrics
	})
	tasks.register('simulate-work', simulateWork, {
		retry: {
			maxAttempts: 3,
			backoff: (attempt) => 250 * attempt
		}
	})
	taskFenceEnabled = fence !== null
}

function stopTasks() {
	tasks?.destroy()
	idempotency?.destroy()
	tasks = null
	taskFenceEnabled = false
	idempotency = null
}

/**
 * Construct timer-owning task primitives only from the adapter runtime init
 * hook. This keeps Vite's build analysis free of PostgreSQL connections and
 * background sweeps.
 *
 * Resolves once the job tables have been compared, whatever the outcome: the
 * runner starts only on a match, and a difference or a comparison that could
 * not run leaves it stopped without rejecting startup. The comparison then
 * repeats in the background (see createTaskSchemaWatch).
 */
export function activateTaskInfrastructure() {
	if (!env.DATABASE_URL) return Promise.resolve()
	if (activationPromise) return activationPromise

	pgClient = createPgClient({ pool: databasePool, connectionString: env.DATABASE_URL })
	schemaWatch = createTaskSchemaWatch({
		check: () => validateTaskSchema(pgClient),
		start: startTasks,
		stop: stopTasks
	})
	activationPromise = schemaWatch.activate()
	return activationPromise
}

/**
 * The jobs component of the health detail: `ok`, `schema-mismatch` (with the
 * first differing table), `checking` before a comparison has completed, or
 * `disabled` without PostgreSQL.
 *
 * @returns {{ status: 'ok' | 'schema-mismatch' | 'checking' | 'disabled', table: string | null }}
 */
export function jobsStatus() {
	if (!env.DATABASE_URL) return { status: 'disabled', table: null }
	return /** @type {any} */ (schemaWatch?.status() ?? { status: 'checking', table: null })
}

/**
 * The idempotency store's erasure hook, or null without Postgres. Composed
 * into the forget-store so live.forget can purge a user's cached RPC
 * results; while the runner is stopped it queries PostgreSQL directly and
 * fails closed if the database cannot service the erasure.
 */
export function idempotencyStore() {
	return env.DATABASE_URL ? idempotencyForget : null
}

/** Stop the schema re-checks and every timer owned by the task and idempotency primitives. */
export function destroyTaskInfrastructure() {
	if (schemaWatch) schemaWatch.destroy()
	else stopTasks()
}

// Erase a visitor's tasks and durable receipts. When the runner is stopped
// (such as during an expand-compatible rollback), query PostgreSQL directly
// through pgClient; fail closed when storage is unavailable or unqualified
// legacy rows remain.
export const taskReceiptForget = {
	async purgeUser(tenantId, userId) {
		if (!env.DATABASE_URL) return 0
		if (typeof userId !== 'string' || userId.length === 0) return 0
		if (tasks) return tasks.purgeUser(tenantId, userId)
		if (!pgClient) throw new Error('Job receipt storage is unavailable')
		return purgeTaskIdentityDirect(pgClient, tenantId, userId)
	}
}
