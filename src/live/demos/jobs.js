// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/jobs - durable Postgres-backed task runner with Redis fence,
 * retry policy, force-takeover, and a live.cron-driven stats / list
 * refresh tick.
 *
 * The pitch: submit a "simulate work" task with a chosen duration and
 * outcome mode (succeed / fail-once / fail-always). The task lands in
 * the `demos_jobs_tasks` Postgres table; a dispatch sweep claims it
 * and runs the registered handler. While it runs, a heartbeat refreshes
 * the per-attempt fence in Postgres AND in Redis. Click "Force takeover"
 * on a running row and `tasks.takeover(taskId)` expires the
 * Postgres fence + releases the Redis mirror; the original handler
 * aborts via AbortSignal on its very next heartbeat tick. The retry
 * policy then re-arms the task; if mode = fail-once, the second
 * attempt commits.
 *
 * Four primitives in one demo:
 *
 *  - createTaskRunner (postgres/tasks): registered task with retry
 *    policy. run() is inline; enqueue() lets the dispatch sweep claim
 *    rows asynchronously so the page stays responsive while the
 *    handler runs. tasks.list() / tasks.counts() / tasks.takeover()
 *    are the public observability + operator surface; we use them
 *    instead of raw SQL so the demo is decoupled from the runner's
 *    internal column names.
 *
 *  - createRedisFence (redis/fence): paired with the task runner so
 *    fence-loss is detected on every heartbeat tick from BOTH
 *    Postgres AND Redis. Force-takeover is the visible reproducer.
 *
 *  - createIdempotencyStore (postgres/idempotency): caller retry
 *    dedup, wired into the runner for the run() path. This cache
 *    is separate from durable submission receipts: enqueueOnce() uses
 *    the PostgreSQL ledger to return the same task id across retries.
 *
 *  - live.cron (svelte-realtime): 1Hz tick that re-reads the table
 *    via tasks.list() / tasks.counts() and publishes both snapshots.
 *    Polling beats LISTEN/NOTIFY plumbing for a demo; the 
 *    `onStateChange` callback would replace the polling pattern in
 *    production for instant per-row reactivity.
 *
 * Storage is in `demos_jobs_tasks` (created by the versioned pre-traffic
 * migration; runtime DDL is disabled). Demo-friendly: rowTtl = 10 minutes,
 * cleanup every 5 minutes.
 */

import { createHash } from 'node:crypto'
import { live, LiveError } from 'svelte-realtime/server'
import { TOPICS } from '$lib/server/topics'
import { tasks, pgClient, TASKS_TABLE, jobsStatus, taskFenceEnabled } from '$lib/server/tasks'
import { purgeExpiredTaskReceipts } from '$lib/server/task-schema'
import { admitJobReceipt, purgeExpiredJobAdmissions, RECEIPT_MS, RECEIPT_PERMIT_REJECTION } from '$lib/server/job-receipt-admission'
import { sourceDigestOf } from '$lib/server/rpc-budget-key'
import { sessionOf } from '$lib/server/session-revocation'
import { publishToEveryScope } from '$lib/server/tenants'

const VALID_MODES = new Set(['succeed', 'fail-once', 'fail-always'])
const TASK_NAME = 'simulate-work'
const LIST_LIMIT = 30

function postgresAvailable() {
	return tasks !== null && pgClient !== null
}

/**
 * Why the demo cannot run right now, or null when it can. A schema
 * difference names the table, so the refusal says what is wrong; the
 * validator's own text stays in the server log.
 */
function unavailable() {
	if (postgresAvailable()) return null
	const { status, table } = jobsStatus()
	if (status === 'schema-mismatch') {
		return { reason: 'schema', message: `Jobs are unavailable: the ${table} table does not match what this release's task runner expects.` }
	}
	if (status === 'checking') {
		return { reason: 'checking', message: 'Jobs are unavailable until the job tables have been compared with the task runner.' }
	}
	return { reason: 'postgres', message: 'Postgres required for /demos/jobs' }
}

function requireAvailable() {
	const blocked = unavailable()
	if (blocked) throw new LiveError('UNAVAILABLE', blocked.message)
}

/**
 * Page-load probe. The page reads `available` to decide whether to
 * render the demo, a "Postgres required" placeholder, or the reason the
 * job runner is stopped. Shape mirrors the other demos' my{Foo}State
 * convention.
 */
// The browser uses this opaque scope to avoid replaying a pending submission
// after changing tenant or identity. Authorization always uses the live context.
function receiptScope(ctx) {
	return ctx?.user?.id ? createHash('sha256').update(JSON.stringify([ctx.tenantId ?? null, ctx.user.id])).digest('hex') : null
}

function receiptQuery(ctx, key, expectedScope) {
	const scope = receiptScope(ctx)
	if (!scope || (expectedScope !== undefined && expectedScope !== scope)) {
		throw new LiveError('SCOPE_CHANGED', 'Reconnect with the identity and tenant that created this submission.')
	}
	if (typeof key !== 'string' || !key || key.length > 256) throw new LiveError('VALIDATION', 'A submission key of 1 to 256 characters is required.')
	return {
		tenantId: ctx.tenantId ?? null,
		idempotencyKey: createHash('sha256').update(JSON.stringify([ctx.user.id, key])).digest('hex')
	}
}

export const myJobsState = live(async (ctx) => ({
	receiptScope: receiptScope(ctx),
	receiptLifetimeMs: RECEIPT_MS,
	temporaryIdentity: !sessionOf(ctx.ws.getUserData()),
	available: postgresAvailable(),
	unavailable: unavailable(),
	fenceEnabled: taskFenceEnabled,
	modes: Array.from(VALID_MODES),
	listLimit: LIST_LIMIT
}))

const ERROR_NAME_MAX = 64
const ERROR_MESSAGE_MAX = 200
const ERROR_CODE_MAX = 64

/** Cut to `max` UTF-16 units without leaving half of a surrogate pair. */
function clip(value, max) {
	if (value.length <= max) return value
	const out = value.slice(0, max)
	const last = out.charCodeAt(max - 1)
	return last >= 0xd800 && last <= 0xdbff ? out.slice(0, -1) : out
}

/**
 * The part of a failed task's stored error that goes out on the public jobs
 * stream: its name, its message and a string code, each cut to a fixed
 * length. The runner persists the Error with its stack, and depending on
 * its options and the error's size also a cause and `truncated` or
 * `unserialisable` markers; none of that leaves the server. The page
 * renders the message; the name and code are there for anyone reading the
 * stream. A stack would show every visitor the build's chunk paths and the
 * runner's internal call chain.
 */
export function publicError(error) {
	if (!error || typeof error !== 'object') return null
	const out = {
		name: typeof error.name === 'string' ? clip(error.name, ERROR_NAME_MAX) : 'Error',
		message: typeof error.message === 'string' ? clip(error.message, ERROR_MESSAGE_MAX) : ''
	}
	if (typeof error.code === 'string') out.code = clip(error.code, ERROR_CODE_MAX)
	return out
}

/**
 * Read the most recent N task rows. Wraps `tasks.list()` (the
 * public observability API) with the JSON-friendly transform the
 * client expects: Date instances become ms numbers so the wire
 * payload survives JSON.stringify without ISO-string drift in the
 * page's number arithmetic.
 *
 * The `fence` UUID is intentionally not exposed by `tasks.list()` --
 * internal-only, no caller value.
 */
async function readJobs(limit = LIST_LIMIT) {
	if (!tasks) return []
	const rows = await tasks.list({ name: TASK_NAME, limit })
	return rows.map((r) => ({
		id: r.id,
		name: r.name,
		input: r.input && { durationMs: r.input.durationMs, mode: r.input.mode },
		status: r.status,
		result: r.result,
		error: publicError(r.error),
		attempts: r.attempts,
		createdAt: r.createdAt instanceof Date ? r.createdAt.getTime() : Number(r.createdAt) || 0,
		updatedAt: r.updatedAt instanceof Date ? r.updatedAt.getTime() : Number(r.updatedAt) || 0,
		fenceExpiresAt: r.fenceExpiresAt instanceof Date ? r.fenceExpiresAt.getTime() : Number(r.fenceExpiresAt) || 0
	}))
}

/**
 * Read aggregated status counts. Direct pass-through of `tasks.counts()`
 * which already returns the full {pending, running, committed, failed,
 * total} shape with zero buckets included.
 */
async function readStats() {
	const empty = { pending: 0, running: 0, committed: 0, failed: 0, total: 0 }
	if (!tasks) return empty
	return tasks.counts({ name: TASK_NAME })
}

/**
 * Enqueue a simulate-work task. Returns the task id immediately; the
 * dispatch sweep picks it up within ~1s and runs the handler in the
 * background. Pair with the live stream subscription to watch its
 * status transitions.
 */
export const enqueueJob = live(async (ctx, args) => {
	requireAvailable()
	const durationMs = Math.max(200, Math.min(15_000, Math.round(Number(args?.durationMs) || 1000)))
	const mode = VALID_MODES.has(args?.mode) ? args.mode : 'succeed'
	// Older callers without a key still get a new, individually owned job.
	const key = args?.idempotencyKey ?? crypto.randomUUID()
	const query = receiptQuery(ctx, key, args?.receiptScope)
	const visitor = ctx.ws.getUserData()
	const source = sourceDigestOf(visitor)
	if (!source) throw new LiveError('UNAVAILABLE', 'Job submission capacity is unavailable. Try again.')
	const input = { durationMs, mode, owner: { tenantId: query.tenantId, userId: ctx.user.id } }
	let admission
	try {
		admission = await admitJobReceipt(pgClient, {
			...query, name: TASK_NAME, userId: ctx.user.id, source, sessionId: sessionOf(visitor), input
		})
	} catch {
		throw new LiveError('UNAVAILABLE', 'Job submission capacity is unavailable. Try again.')
	}
	if (admission.status === 'recorded') {
		return { ok: true, taskId: admission.taskId, dedupExpiresAt: admission.dedupExpiresAt }
	}
	if (admission.status === 'conflict') {
		throw new LiveError('CONFLICT', 'This submission key already belongs to different job settings.')
	}
	if (admission.status === 'busy') throw new LiveError('UNAVAILABLE', 'Your network has several job submissions in progress. Retry with the same submission key shortly.')
	if (admission.status === 'visitor') throw new LiveError('FULL', 'Your job submission allowance is full. Try again in a few minutes.')
	if (admission.status === 'source') throw new LiveError('FULL', 'The job submission allowance for your network is full. Try again in a few minutes.')
	if (admission.status === 'fleet') throw new LiveError('FULL', 'Job submission capacity is full. Try again in a few minutes.')
	let receipt
	try {
		receipt = await tasks.enqueueOnce(TASK_NAME, {
			...query, dedupTtlMs: RECEIPT_MS, input, requestId: admission.requestId
		})
	} catch (error) {
		if (error?.constraint === RECEIPT_PERMIT_REJECTION) {
			throw new LiveError('UNAVAILABLE', 'Job submission capacity changed. Retry the same submission.')
		}
		if (error?.code === 'TASK_ENQUEUE_CONFLICT') throw new LiveError('CONFLICT', 'This submission key already belongs to different job settings.')
		// The runner's own pending limits refused the insert; nothing was queued.
		if (error?.code === 'TASK_ENQUEUE_CAPACITY') throw new LiveError('FULL', 'The job queue is full. Try again in a few minutes.')
		if (error?.code === 'TASK_ENQUEUE_OUTCOME_UNKNOWN' || error?.code === 'TASK_ENQUEUE_UNSETTLED') {
			throw new LiveError('ENQUEUE_UNCONFIRMED', 'Check the receipt or retry with the same submission key.')
		}
		throw error
	}
	// The receipt is already committed. A failed view refresh must not
	// discard it; the ordinary jobs ticker will refresh both streams.
	try {
		publishToEveryScope(ctx, TOPICS.demoJobsList, 'set', await readJobs())
		publishToEveryScope(ctx, TOPICS.demoJobsStats, 'set', await readStats())
	} catch { /* the periodic publisher retries */ }
	return { ok: true, ...receipt }
})

export const lookupJobReceipt = live(async (ctx, args) => {
	requireAvailable()
	const query = receiptQuery(ctx, args?.idempotencyKey, args?.receiptScope)
	return tasks.lookupEnqueueReceipt(TASK_NAME, query)
})

/**
 * Force a running attempt to abort. Promotes the documented "drain
 * this instance" pattern from raw-SQL hack to a public API call:
 * `tasks.takeover(taskId)` expires the Postgres fence AND releases
 * the Redis mirror so the in-flight handler aborts on its very next
 * heartbeat tick. The recovery sweep then reclaims the row and
 * re-drives the handler under the registered retry policy.
 *
 * Returns `false` for rows that aren't running (already terminal,
 * never existed, or somebody else expired it first); a double-click
 * is a no-op rather than a 4xx.
 */
export const forceTakeover = live(async (ctx, taskId) => {
	requireAvailable()
	if (typeof taskId !== 'string' || taskId.length === 0) {
		throw new LiveError('VALIDATION', 'taskId required')
	}
	const takenOver = await tasks.takeover(taskId)
	if (takenOver) {
		publishToEveryScope(ctx, TOPICS.demoJobsList, 'set', await readJobs())
	}
	return { ok: true, takenOver }
})

/**
 * Clear all simulate-work task rows. Demo escape hatch so the gallery
 * doesn't accumulate stale rows between sessions. TRUNCATE-equivalent
 * but scoped to the demo's task name so any other named tasks (none
 * today, but the table is shared if more demos ever land) stay put.
 */
export const clearJobs = live(async (ctx) => {
	requireAvailable()
	await pgClient.query(`DELETE FROM ${TASKS_TABLE} WHERE name = $1`, [TASK_NAME])
	publishToEveryScope(ctx, TOPICS.demoJobsList, 'set', [])
	publishToEveryScope(ctx, TOPICS.demoJobsStats, 'set', await readStats())
	return { ok: true }
})

/**
 * DELETE every simulate-work row. Same SQL as clearJobs; safe even
 * when a row is mid-run because the registered handler's heartbeat
 * detects the missing fence on the next tick and aborts. Postgres
 * unavailable -> no-op (the demo never wrote anything).
 */
export async function purge(ctx) {
	if (!pgClient) return { available: false }
	const res = await pgClient.query(`DELETE FROM ${TASKS_TABLE} WHERE name = $1`, [TASK_NAME])
	const deletedReceipts = await purgeExpiredTaskReceipts(pgClient)
	await purgeExpiredJobAdmissions(pgClient)
	publishToEveryScope(ctx, TOPICS.demoJobsList, 'set', [])
	publishToEveryScope(ctx, TOPICS.demoJobsStats, 'set', await readStats())
	return { deleted: res?.rowCount ?? 0, deletedReceipts }
}

/**
 * Live stream of the recent task list. `merge: 'set'` because each
 * publish replaces the entire list - simpler than tracking per-row
 * crud events when the runner's state machine is internal.
 */
export const jobsList = live.stream(
	TOPICS.demoJobsList,
	async () => readJobs(),
	{ merge: 'set' }
)

/**
 * Live stream of status counts. Same set-replace shape; the page
 * renders a five-cell strip from the snapshot.
 */
export const jobsStats = live.stream(
	TOPICS.demoJobsStats,
	async () => readStats(),
	{ merge: 'set' }
)

/**
 * 1Hz refresh tick. Re-reads the runner's table via the public
 * tasks.list() / tasks.counts() API and publishes both snapshots
 * so subscribers see status transitions (pending -> running ->
 * committed/failed) without a per-event trigger. Polling is fine
 * for a demo at this scale; the `onStateChange` callback
 * is the production-shape alternative for instant per-row updates.
 *
 * The cron always runs (no postgresAvailable() gate) so the stream
 * loaders return a non-empty placeholder shape even when DB is down;
 * the page reads myJobsState().available to decide what to render.
 */
export const refreshTick = live.cron('* * * * * *', TOPICS.demoJobsList, async (ctx) => {
	if (!postgresAvailable()) return
	publishToEveryScope(ctx, TOPICS.demoJobsList, 'set', await readJobs())
	publishToEveryScope(ctx, TOPICS.demoJobsStats, 'set', await readStats())
})
