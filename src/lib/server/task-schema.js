/**
 * The durable jobs tables and the boot check that guards them.
 *
 * The task runner and idempotency store run with automatic DDL disabled, so
 * the versioned migrations own these tables and nothing at runtime compares
 * them with what the installed extension queries. An extension upgrade that
 * needs a column no migration adds would otherwise boot cleanly and fail
 * every dispatch, recovery and cleanup sweep once a second.
 *
 * No `$lib` imports: the PostgreSQL integration suite runs this module
 * directly against freshly migrated schemas.
 */

import { validateSchema } from 'svelte-adapter-uws-extensions/postgres'

export const TASKS_TABLE = 'demos_jobs_tasks'
export const TASKS_IDEMPOTENCY_TABLE = 'demos_jobs_idempotency'

/**
 * Compare the migrated job tables with the schema the installed extension
 * expects, through its read-only catalog check: columns, primary keys,
 * indexes, check constraints, table privileges and the enqueue receipts
 * table. Rejects with the first difference it finds. Issues no DDL, so the
 * runtime role needs no schema rights for it.
 *
 * @param {import('svelte-adapter-uws-extensions/postgres').PgClient} client
 * @returns {Promise<void>}
 */
export async function validateTaskSchema(client) {
	await Promise.all([
		validateSchema(client, { store: 'tasks', table: TASKS_TABLE }),
		validateSchema(client, { store: 'idempotency', table: TASKS_IDEMPOTENCY_TABLE })
	])
}
