/**
 * Dependency-aware readiness shared by the public health route and the
 * per-container Unix-socket probe. Raw dependency errors and connection
 * strings never leave this module.
 */

import { isMainThread, parentPort } from 'node:worker_threads'
import * as env from '$app/env/private'
import { databasePool } from '$lib/server/db'
import { breaker, redis } from '$lib/server/redis'
import { boundedIntEnv } from '$lib/server/env-int'
import { REQUIRED_MIGRATIONS } from '$lib/server/required-migrations'
import { jobsStatus } from '$lib/server/tasks'

const DEFAULT_TIMEOUT_MS = 2500
const READINESS_TIMEOUT_MS = boundedIntEnv(process.env.READINESS_TIMEOUT_MS, { min: 250, max: 10_000, fallback: DEFAULT_TIMEOUT_MS })

let draining = false
let drainSignalsWired = false

export function markDraining() {
	draining = true
}

export function isProcessDraining() {
	return draining
}

export function resetDrainForTest() {
	draining = false
}

/**
 * Wire server-runtime drain notifications so /readyz flips to 503 the moment
 * graceful shutdown begins (including before any load-balancer drain delay).
 * Called from hooks.ws.js init() so importing this module in unit tests never
 * intercepts OS signals.
 */
export function wireDrainSignals() {
	if (drainSignalsWired) return
	drainSignalsWired = true
	if (typeof process !== 'undefined' && typeof process.on === 'function') {
		process.on('sveltekit:shutdown', markDraining)
		if (isMainThread) {
			for (const signal of ['SIGTERM', 'SIGINT']) {
				if (process.listenerCount(signal) > 0) process.on(signal, markDraining)
			}
		}
	}
	if (!isMainThread && parentPort) {
		parentPort.on('message', (msg) => {
			if (msg?.type === 'drain' || msg?.type === 'shutdown') markDraining()
		})
	}
}

/**
 * Pure process liveness check: zero database or Redis coupling so transient
 * dependency outages never trigger container restart loops.
 */
export function checkLiveness() {
	return { status: 'ok' }
}

async function withinBudget(operation) {
	let timer
	try {
		return await Promise.race([
			operation,
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error('readiness timeout')), READINESS_TIMEOUT_MS)
				if (timer.unref) timer.unref()
			})
		])
	} finally {
		clearTimeout(timer)
	}
}

async function checkPostgres() {
	if (!env.DATABASE_URL || !databasePool) return { status: 'disabled', latencyMs: 0 }
	const started = performance.now()
	try {
		const result = await withinBudget(databasePool.query({
			text: `
				SELECT count(*)::integer AS applied
				  FROM schema_migration
				 WHERE schema_migration_id = ANY($1::text[])
				   AND to_regclass('public.board') IS NOT NULL
				   AND to_regclass('public.note') IS NOT NULL
				   AND to_regclass('public.demos_jobs_tasks') IS NOT NULL
				   AND to_regclass('public.demos_jobs_idempotency') IS NOT NULL
				   AND to_regclass('public.demos_jobs_tasks_receipts') IS NOT NULL
			`,
			values: [REQUIRED_MIGRATIONS],
			query_timeout: READINESS_TIMEOUT_MS
		}))
		const ready = result.rows[0]?.applied === REQUIRED_MIGRATIONS.length
		return {
			status: ready ? 'ok' : 'schema-pending',
			latencyMs: Math.round(performance.now() - started)
		}
	} catch {
		return { status: 'down', latencyMs: Math.round(performance.now() - started) }
	}
}

async function checkRedis() {
	if (!env.REDIS_URL) return { status: 'disabled', latencyMs: 0 }
	const started = performance.now()
	try {
		const response = await withinBudget(redis.redis.ping())
		const status = response !== 'PONG'
			? 'down'
			: breaker.isHealthy ? 'ok' : 'recovering'
		return {
			status,
			latencyMs: Math.round(performance.now() - started)
		}
	} catch {
		return { status: 'down', latencyMs: Math.round(performance.now() - started) }
	}
}

function drainingResponse() {
	return { status: 'draining', checks: { drain: { status: 'draining' } } }
}

/**
 * `checks.jobs` reports whether the job tables match the installed task
 * runner, but never makes the process not-ready: a rollback runs an older
 * image against a newer schema, and a health check that failed on that would
 * roll the deployment back into the same state. Only /demos/jobs is degraded.
 */
export async function checkReadiness() {
	if (draining) return drainingResponse()
	const [postgres, redisCheck] = await Promise.all([checkPostgres(), checkRedis()])
	if (draining) return drainingResponse()
	const acceptable = new Set(['ok', 'disabled'])
	const ok = acceptable.has(postgres.status) && acceptable.has(redisCheck.status)
	return {
		status: ok ? 'ok' : 'not-ready',
		checks: { postgres, redis: redisCheck, jobs: jobsStatus() }
	}
}
