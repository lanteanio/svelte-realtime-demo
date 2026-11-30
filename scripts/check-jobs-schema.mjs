// Compare the durable jobs tables with what the installed
// svelte-adapter-uws-extensions expects, read-only, and exit non-zero on a
// difference or when the comparison cannot run. deploy.sh runs it with the
// new image after the migrations and before any replica is replaced; it can
// also be run by hand against a live database:
//
//   docker compose -f docker-compose.yml run --rm --no-deps app node scripts/check-jobs-schema.mjs
//
// It uses DATABASE_URL (and libpq's PGOPTIONS, if set) and runs every query
// on one session set to default_transaction_read_only first, so any write it
// attempted would fail.

import { pathToFileURL } from 'node:url'
import pg from 'pg'
import { createPgClient } from 'svelte-adapter-uws-extensions/postgres'
import { TASK_SCHEMA_STORES, TaskSchemaError, describeTaskSchemaError, validateTaskSchema } from '../src/lib/server/task-schema.js'

/**
 * A pool of one connection that is never closed while idle, opened and set
 * read-only before anything else runs on it, so every query refuses writes.
 */
export async function openReadOnlyPool(connectionString) {
	const pool = new pg.Pool({ connectionString, max: 1, idleTimeoutMillis: 0, connectionTimeoutMillis: 10_000 })
	try {
		const session = await pool.connect()
		try {
			await session.query('SET default_transaction_read_only = on')
		} finally {
			session.release()
		}
	} catch (error) {
		await pool.end()
		throw error
	}
	return pool
}

async function main() {
	const connectionString = process.env.DATABASE_URL
	if (!connectionString) {
		console.error('[jobs-schema] DATABASE_URL is required')
		return 2
	}
	const tables = TASK_SCHEMA_STORES.map(({ table }) => table).join(' and ')
	let pool = null
	let client = null
	try {
		pool = await openReadOnlyPool(connectionString)
		client = createPgClient({ pool })
		await validateTaskSchema(client)
		console.log(`[jobs-schema] ${tables} match the installed svelte-adapter-uws-extensions.`)
		return 0
	} catch (error) {
		if (error instanceof TaskSchemaError) console.error(describeTaskSchemaError(error))
		else console.error(`[jobs-schema] could not compare ${tables}: ${error?.code ?? error?.name ?? 'error'}: ${error?.message ?? error}`)
		return 1
	} finally {
		await client?.end()
		await pool?.end()
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.exitCode = await main()
}
