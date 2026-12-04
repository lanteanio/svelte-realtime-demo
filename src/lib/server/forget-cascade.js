/**
 * Erase one identity in every scope it can carry.
 *
 * Forget me ends the identity's session everywhere before this runs, so the
 * identity can never come back under any tenant. Erasing only the tenant the
 * session happened to carry would leave rows that nobody can reach or erase
 * again, so the cascade covers the identity as a whole: each app-owned family
 * once, then the framework's per-user state once per scope.
 *
 * Every part runs even when an earlier one failed. The call resolves only when
 * all of them confirmed. Otherwise it rejects with FORGET_INCOMPLETE, and the
 * error's details list what was erased and what is left, so a failed answer
 * never hides a deletion that already happened. Each part is idempotent, so a
 * retry runs them all again.
 *
 * No $lib imports: the unit tests drive it with stand-ins.
 */

import { LiveError } from 'svelte-realtime/server'

const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/

/** @param {string | null} tenantId */
export const scopeLabel = (tenantId) => tenantId ?? 'no tenant'

/**
 * One count per surface across the scopes. Every surface but one is kept per
 * tenant, so its counts add up. Aggregate holders belong to the process, not
 * to a tenant: each scope's run resets the same holders again, so that surface
 * reports the largest count any scope saw, not the sum.
 * @param {Array<{ surfaces: Record<string, number> }>} results
 * @returns {Record<string, number>}
 */
export function mergeSurfaces(results) {
	/** @type {Record<string, number>} */
	const merged = {}
	for (const { surfaces } of results) {
		for (const [name, count] of Object.entries(surfaces)) {
			merged[name] = name === 'aggregateCohorts' ? Math.max(merged[name] ?? 0, count) : (merged[name] ?? 0) + count
		}
	}
	return merged
}

/**
 * @param {string} userId
 * @param {{
 *   families: Array<[string, (userId: string) => Promise<number>]>,
 *   scopes: Array<string | null>,
 *   forget: (userId: string, tenantId: string | null) => Promise<{ rowsAffected: number, surfaces: Record<string, number> }>,
 *   onError?: (family: string, error: unknown, userId: string) => void
 * }} parts
 */
export async function eraseIdentity(userId, { families, scopes, forget, onError = reportFamilyError }) {
	/** @type {Record<string, number>} */
	const app = {}
	/** @type {string[]} */
	const appLeft = []
	for (const [name, erase] of families) {
		try {
			const count = await erase(userId)
			if (!Number.isSafeInteger(count) || count < 0) throw new Error(`${name} did not report a count`)
			app[name] = count
		} catch (error) {
			appLeft.push(name)
			try { onError(name, error, userId) } catch { /* logging must not abort erasure */ }
		}
	}

	/** @type {Array<{ tenantId: string | null, rowsAffected: number, surfaces: Record<string, number> }>} */
	const done = []
	/** @type {Array<{ tenantId: string | null, code: string }>} */
	const scopesLeft = []
	for (const tenantId of scopes) {
		try {
			const { rowsAffected, surfaces } = await forget(userId, tenantId)
			done.push({ tenantId, rowsAffected, surfaces: { ...surfaces } })
		} catch (error) {
			const code = /** @type {any} */ (error)?.code
			scopesLeft.push({ tenantId, code: typeof code === 'string' && ERROR_CODE.test(code) ? code : 'FORGET_INCOMPLETE' })
			try {
				console.error('[forget-cascade] framework erasure failed', { scope: scopeLabel(tenantId), message: failureMessage(error, userId) })
			} catch { /* logging must not abort erasure */ }
		}
	}

	if (appLeft.length > 0 || scopesLeft.length > 0) {
		const left = [...appLeft, ...scopesLeft.map(({ tenantId }) => `framework state for ${scopeLabel(tenantId)}`)]
		throw new LiveError('FORGET_INCOMPLETE', `Erasure is not complete. Still to erase: ${left.join(', ')}. Press Forget me again to finish.`, {
			details: {
				erased: { app, scopes: done },
				left: { app: appLeft, scopes: scopesLeft }
			}
		})
	}

	const framework = mergeSurfaces(done)
	const surfaces = { ...app, ...framework }
	// ownerSuccessions counts hand-off announcements, not erased rows, so it
	// stays out of rowsAffected the same way it does in live.forget.
	const rowsAffected = Object.entries(surfaces)
		.reduce((sum, [name, count]) => name === 'ownerSuccessions' ? sum : sum + count, 0)
	return {
		ok: true,
		at: Date.now(),
		rowsAffected,
		surfaces,
		scopes: done.map(({ tenantId, rowsAffected: rows }) => ({ tenantId, rowsAffected: rows }))
	}
}

/** @param {string} family @param {unknown} error @param {string} userId */
function reportFamilyError(family, error, userId) {
	console.error('[forget-cascade] app family erasure failed', { family, message: failureMessage(error, userId) })
}

/** @param {unknown} error @param {string} userId */
function failureMessage(error, userId) {
	let raw
	try {
		raw = String(error instanceof Error ? error.message : error)
	} catch {
		raw = 'non-stringifiable error'
	}
	return userId ? raw.replaceAll(userId, '[redacted]') : raw
}
