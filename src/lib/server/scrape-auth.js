import { tokenEquals } from 'svelte-adapter-uws-extensions/prometheus'

/**
 * Constant-time scrape-token gate shared by /metrics and /api/field-performance.
 *
 * - When `METRICS_SCRAPE_TOKEN` is set, requires a constant-time match on
 *   `X-Scrape-Token`.
 * - In production (`NODE_ENV === 'production'`), fails closed when
 *   `METRICS_SCRAPE_TOKEN` is unset unless `METRICS_ALLOW_UNAUTHENTICATED=1`
 *   is explicitly opted in for trusted internal-only scraping.
 * - In non-production dev/test environments without a token, stays open.
 *
 * @param {Request} request
 * @param {Record<string, string | undefined>} [sourceEnv]
 * @returns {boolean}
 */
export function isAuthorizedScrape(request, sourceEnv = process.env) {
	const expected = sourceEnv.METRICS_SCRAPE_TOKEN?.trim()
	if (expected) {
		const provided = request.headers.get('x-scrape-token')
		return typeof provided === 'string' && tokenEquals(provided, expected)
	}
	if (sourceEnv.NODE_ENV === 'production' && sourceEnv.METRICS_ALLOW_UNAUTHENTICATED !== '1') {
		return false
	}
	return true
}

/**
 * Constant-time bearer-token gate for the fail-closed /__realtime/* admin plane.
 * Always rejects when `expectedToken` is empty, whitespace-only, or unset so
 * `"Bearer "` is never accepted against an empty token.
 *
 * @param {Request} request
 * @param {string | undefined} expectedToken
 * @returns {boolean}
 */
export function isAuthorizedAdminBearer(request, expectedToken) {
	const trimmed = expectedToken?.trim()
	if (!trimmed) return false
	const provided = request.headers.get('authorization')
	if (typeof provided !== 'string') return false
	return tokenEquals(provided, `Bearer ${trimmed}`)
}
