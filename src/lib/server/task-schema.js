/**
 * The durable jobs tables, the check that compares them with the installed
 * extension, and the watch that keeps the job runner off a table that no
 * longer matches.
 *
 * The task runner and idempotency store run with automatic DDL disabled, so
 * the versioned migrations own these tables. Without this check, an
 * extension upgrade that needs a column no migration adds would boot
 * cleanly and fail the dispatch (1 s), recovery (2 s) and cleanup (5 min)
 * sweeps on every interval.
 *
 * A difference only stops the job runner; it never stops the process. A
 * rollback to an older image runs that image against a schema that is ahead
 * of it, which the extension's validator refuses as well, and the rest of
 * the site has to keep serving through that.
 *
 * No `$lib` imports: the PostgreSQL integration suite and
 * scripts/check-jobs-schema.mjs run this module directly.
 */

import { validateSchema } from 'svelte-adapter-uws-extensions/postgres'

export const TASKS_TABLE = 'demos_jobs_tasks'
export const TASKS_IDEMPOTENCY_TABLE = 'demos_jobs_idempotency'
export const TASK_SCHEMA_STORES = Object.freeze([
	Object.freeze({ store: 'tasks', table: TASKS_TABLE }),
	Object.freeze({ store: 'idempotency', table: TASKS_IDEMPOTENCY_TABLE })
])

/** How often a running process compares the tables again. */
export const TASK_SCHEMA_RECHECK_MS = 30_000

/** A completed comparison found at least one job table that differs. */
export class TaskSchemaError extends Error {
	/** @param {{ table: string, difference: string }[]} differences */
	constructor(differences) {
		super(differences.map(({ table, difference }) => `${table}: ${difference}`).join('; '))
		this.name = 'TaskSchemaError'
		this.differences = differences
		this.table = differences[0].table
	}
}

/**
 * The validator reports a difference as a plain Error with one of these
 * prefixes. Anything else (a connection error, a timeout, an error with a
 * SQLSTATE) means the comparison did not complete.
 */
function isSchemaDifference(error) {
	return error instanceof Error && !(/** @type {any} */ (error).code)
		&& /^postgres (schema|migrations): /.test(error.message)
}

/**
 * Compare both job tables with the schema the installed extension declares,
 * through its read-only catalog check: columns with their type, nullability
 * and default, primary keys, indexes, check constraints, table privileges,
 * the enqueue receipts table and the extension's migration ledger. Issues no
 * DDL.
 *
 * Resolves when both match. Rejects with a TaskSchemaError naming every table
 * that differs, or with the underlying error when the comparison could not
 * run at all.
 *
 * @param {import('svelte-adapter-uws-extensions/postgres').PgClient} client
 * @returns {Promise<void>}
 */
export async function validateTaskSchema(client) {
	const results = await Promise.allSettled(TASK_SCHEMA_STORES.map(({ store, table }) => validateSchema(client, { store, table })))
	const differences = []
	let failure = null
	results.forEach((result, index) => {
		if (result.status === 'fulfilled') return
		if (isSchemaDifference(result.reason)) differences.push({ table: TASK_SCHEMA_STORES[index].table, difference: result.reason.message })
		else failure ??= result.reason
	})
	if (differences.length) throw new TaskSchemaError(differences)
	if (failure) throw failure
}

/** The line an operator reads when the job tables differ. */
export function describeTaskSchemaError(error) {
	return `[jobs] ${error.message}. The job tables do not match what the installed svelte-adapter-uws-extensions expects; they are owned by the SQL files in migrations/.`
}

/**
 * Keep the job runner running exactly while the tables match.
 *
 * `activate()` runs the first check and resolves either way. After that the
 * check repeats every `intervalMs`, starting at a random offset so replicas
 * that boot together do not query the catalog in the same second. Only a
 * completed comparison changes anything: a match starts the runner if it is
 * stopped, a difference stops it if it runs. A check that could not run
 * leaves the runner as it is.
 *
 * @param {{
 *   check: () => Promise<void>,
 *   start: () => void | Promise<void>,
 *   stop: () => void | Promise<void>,
 *   intervalMs?: number,
 *   random?: () => number,
 *   log?: (line: string) => void,
 *   setTimer?: (callback: () => void, delay: number) => any,
 *   clearTimer?: (timer: any) => void
 * }} options
 */
export function createTaskSchemaWatch({
	check, start, stop,
	intervalMs = TASK_SCHEMA_RECHECK_MS,
	random = Math.random,
	log = console.error,
	setTimer = setTimeout,
	clearTimer = clearTimeout
}) {
	let status = 'checking'
	let table = null
	let running = false
	let destroyed = false
	let timer = null
	let pending = null
	let reported = null

	async function compare() {
		try {
			await check()
		} catch (caught) {
			const error = /** @type {any} */ (caught)
			if (destroyed) return
			if (!(error instanceof TaskSchemaError)) {
				const line = `[jobs] could not compare the job tables (${error?.code ?? error?.name ?? 'error'}); the job runner stays ${running ? 'running' : 'stopped'} until a comparison completes.`
				if (line !== reported) { reported = line; log(line) }
				return
			}
			status = 'schema-mismatch'
			table = error.table
			if (running) {
				running = false
				await stop()
			}
			const line = `${describeTaskSchemaError(error)} The job runner is stopped and /demos/jobs answers unavailable.`
			if (line !== reported) { reported = line; log(line) }
			return
		}
		if (destroyed) return
		if (!running) {
			await start()
			running = true
		}
		if (status === 'schema-mismatch') log('[jobs] the job tables match the installed extension again; the job runner is running.')
		status = 'ok'
		table = null
		reported = null
	}

	function run() {
		pending ??= compare().finally(() => { pending = null })
		return pending
	}

	function schedule(delay) {
		if (destroyed) return
		timer = setTimer(async () => {
			await run().catch((error) => log(`[jobs] the job runner could not be started or stopped: ${error?.message ?? error}`))
			schedule(intervalMs)
		}, delay)
		timer?.unref?.()
	}

	return {
		async activate() {
			await run()
			schedule(Math.floor(random() * intervalMs))
		},
		/** Compare now; resolves when this comparison has been applied. */
		recheck: run,
		status: () => ({ status, table }),
		/** Stops the runner and the re-checks at once; a comparison in flight changes nothing afterwards. */
		destroy() {
			destroyed = true
			clearTimer(timer)
			if (running) {
				running = false
				return stop()
			}
		}
	}
}
