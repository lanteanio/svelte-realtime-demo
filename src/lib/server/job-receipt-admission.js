import { createHash } from 'node:crypto'
import { JOB_RECEIPT_ADMISSIONS_TABLE as ADMISSIONS, TASKS_RECEIPTS_TABLE } from './task-schema.js'

const LIMITS = Object.freeze({ visitor: 32, source: 128, fleet: 2048 })
export const RECEIPT_MS = 10 * 60 * 1000
export const RECEIPT_PERMIT_REJECTION = 'demos_jobs_receipt_permit'
// The task insert verifies this permit on PostgreSQL's clock and then charges
// the full receipt lifetime in that same transaction.
const PERMIT_MS = 30_000
/** @type {WeakMap<import('pg').Pool, Map<string, number>>} */
const inFlightByPool = new WeakMap()

/**
 * Reserve capacity before asking the task runner to enqueue. Reservations
 * survive process loss and are shared by all workers. The receipt payload
 * stays independent of network addresses, so moving to a different address
 * does not change the result of a retry.
 *
 * @param {import('svelte-adapter-uws-extensions/postgres').PgClient} client
 * @param {{ name: string, tenantId: string | null, idempotencyKey: string,
 *   userId: string, source: string, sessionId: string | null, input: object }} request
 * @returns {Promise<{ status: 'visitor' | 'source' | 'fleet' | 'conflict' | 'busy' }
 *   | { status: 'admitted', requestId: string }
 *   | { status: 'recorded', taskId: string, dedupExpiresAt: number }>}
 */
export async function admitJobReceipt(client, {
	name, tenantId, idempotencyKey, userId, source, sessionId, input
}) {
	const scope = JSON.stringify([tenantId, name, idempotencyKey])
	const visitor = sessionId
		? createHash('sha256').update(JSON.stringify(['session', tenantId, sessionId])).digest('hex')
		: source
	const pool = client.pool
	let inFlight = inFlightByPool.get(pool)
	if (!inFlight) inFlightByPool.set(pool, inFlight = new Map())
	const sourceLimit = Math.max(1, Math.floor((pool.options.max ?? 10) / 4))
	const active = inFlight.get(source) ?? 0
	if (active >= sourceLimit) return { status: 'busy' }
	inFlight.set(source, active + 1)
	try {
		return await withReceiptLedger(client, async conn => {
			await deleteExpired(conn)
			return decide(conn, { scope, visitor, source, tenantId, userId, anonymous: !sessionId, input })
		})
	} finally {
		const remaining = (inFlight.get(source) ?? 1) - 1
		if (remaining > 0) inFlight.set(source, remaining)
		else inFlight.delete(source)
	}
}

/**
 * @template T
 * @param {import('svelte-adapter-uws-extensions/postgres').PgClient} client
 * @param {(conn: import('pg').PoolClient) => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withReceiptLedger(client, work) {
	const conn = await client.connect()
	let discard
	const onError = error => { discard ??= error }
	conn.on('error', onError)
	try {
		await conn.query('BEGIN')
		await conn.query("SET LOCAL lock_timeout = '1s'; SET LOCAL statement_timeout = '3s'")
		await conn.query(`SELECT pg_advisory_xact_lock($1::regclass::oid::bigint)`, [ADMISSIONS])
		const decision = await work(conn)
		await conn.query('COMMIT')
		return decision
	} catch (error) {
		try {
			await conn.query('ROLLBACK')
		} catch (rollbackError) {
			discard = /** @type {Error} */ (rollbackError)
		}
		throw error
	} finally {
		conn.removeListener('error', onError)
		conn.release(discard)
	}
}

/**
 * @param {import('pg').PoolClient} conn
 * @param {{scope: string, visitor: string, source: string, tenantId: string | null,
 *   userId: string, anonymous: boolean, input: object}} request
 * @returns {ReturnType<typeof admitJobReceipt>}
 */
async function decide(conn, { scope, visitor, source, tenantId, userId, anonymous, input }) {
	// Compute the prior result and occupancy from one snapshot. A legacy
	// worker may insert a receipt without taking this application's lock.
	const { rows: [usage] } = await conn.query(
		`WITH live_receipts AS (
		     SELECT scope, tenant_id, user_id, svti_tasks_id, dedup_expires_at, input, identity_version
		       FROM ${TASKS_RECEIPTS_TABLE}
		      WHERE dedup_expires_at > floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint
		 ), occupancy AS (
		     SELECT count(*)::int AS fleet,
		            count(*) FILTER (WHERE a.source_digest = $2)::int AS source,
		            count(*) FILTER (
		                WHERE a.visitor_digest = $3
		                   OR (a.scope IS NULL AND NOT $4
		                       AND r.tenant_id IS NOT DISTINCT FROM $5 AND r.user_id = $6)
		            )::int AS visitor,
		            max(a.permit_id::text) FILTER (WHERE a.scope = $1) AS permit_id
		       FROM ${ADMISSIONS} a FULL JOIN live_receipts r ON a.scope = r.scope
		 )
		 SELECT occupancy.*, target.svti_tasks_id, target.dedup_expires_at,
		        target.input = $7::text AND target.identity_version = 1
		          AND target.tenant_id IS NOT DISTINCT FROM $5 AND target.user_id = $6 AS matches
		   FROM occupancy LEFT JOIN live_receipts target ON target.scope = $1`,
		[scope, source, visitor, anonymous, tenantId, userId, JSON.stringify(input)]
	)
	if (usage.svti_tasks_id) {
		if (!usage.matches) return { status: 'conflict' }
		return { status: 'recorded', taskId: usage.svti_tasks_id, dedupExpiresAt: Number(usage.dedup_expires_at) }
	}
	if (usage.permit_id) {
		const { rows: [renewed] } = await conn.query(
			`UPDATE ${ADMISSIONS}
			    SET permit_id = CASE WHEN permit_expires_at > statement_timestamp() THEN permit_id ELSE gen_random_uuid() END,
			        permit_expires_at = statement_timestamp() + $2::integer * interval '1 millisecond',
			        expires_at = greatest(expires_at, statement_timestamp() + $2::integer * interval '1 millisecond')
			  WHERE scope = $1 RETURNING permit_id`,
			[scope, PERMIT_MS]
		)
		return { status: 'admitted', requestId: `demo-job-receipt:${renewed.permit_id}` }
	}
	if (usage.visitor >= LIMITS.visitor) return { status: 'visitor' }
	if (usage.source >= LIMITS.source) return { status: 'source' }
	if (usage.fleet >= LIMITS.fleet) return { status: 'fleet' }
	const { rows: [inserted] } = await conn.query(
		`INSERT INTO ${ADMISSIONS} (scope, source_digest, visitor_digest, expires_at, permit_expires_at)
		 SELECT $1, $2, $3, expires_at, expires_at
		   FROM (SELECT statement_timestamp() + $4::integer * interval '1 millisecond' AS expires_at) AS time
		 RETURNING permit_id`,
		[scope, source, visitor, PERMIT_MS]
	)
	return { status: 'admitted', requestId: `demo-job-receipt:${inserted.permit_id}` }
}

/** @param {import('pg').PoolClient} conn */
async function deleteExpired(conn) {
	await conn.query(
		`DELETE FROM ${ADMISSIONS} a
		  WHERE a.expires_at <= clock_timestamp()
		    AND NOT EXISTS (
		        SELECT 1 FROM ${TASKS_RECEIPTS_TABLE} r
		         WHERE r.scope = a.scope
		           AND r.dedup_expires_at > floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint
		    )`
	)
}

/**
 * @param {import('svelte-adapter-uws-extensions/postgres').PgClient} client
 */
export async function purgeExpiredJobAdmissions(client) {
	await withReceiptLedger(client, deleteExpired)
}
