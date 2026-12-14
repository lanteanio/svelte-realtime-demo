import { createHmac, randomBytes } from 'node:crypto'

const CONTROL_CHARS = /[\x00-\x1f\x7f]/g
// Ephemeral per-process key so repeated refusals from the same client IP stay
// correlatable within logs while preventing offline reversal of the IPv4 space.
const IP_HMAC_KEY = randomBytes(32)

/**
 * Format an untrusted header or URL field for single-line structured logs so
 * spaces, `key=value` tokens, quotes, and control characters cannot forge
 * additional log entries or fields.
 *
 * @param {unknown} value
 * @param {number} [maxLen]
 * @returns {string}
 */
export function sanitizeLogValue(value, maxLen = 200) {
	if (value === null || value === undefined) return '"(absent)"'
	const text = String(value).replace(CONTROL_CHARS, ' ')
	const bounded = text.length > maxLen ? text.slice(0, maxLen) + '...' : text
	return JSON.stringify(bounded)
}

/**
 * Redact a raw client IP address into a short deterministic non-PII digest
 * so operators can correlate repeat refusals without writing raw visitor IPs
 * into persistent logs.
 *
 * @param {unknown} ip
 * @returns {string}
 */
export function redactClientIp(ip) {
	if (typeof ip !== 'string' || !ip.trim()) return '(unknown)'
	return 'ip:' + createHmac('sha256', IP_HMAC_KEY).update(ip.trim()).digest('hex').slice(0, 12)
}

/**
 * Extract a single-line safe summary from an unexpected error object.
 *
 * @param {unknown} error
 * @returns {{ name: string, code: string | null, message: string }}
 */
export function summarizeLogError(error) {
	const err = /** @type {any} */ (error)
	const name = typeof err?.name === 'string' ? err.name.replace(CONTROL_CHARS, ' ').slice(0, 80) : 'Error'
	const code = typeof err?.code === 'string' || typeof err?.code === 'number'
		? String(err.code).replace(CONTROL_CHARS, ' ').slice(0, 64)
		: null
	const rawMessage = typeof err?.message === 'string' ? err.message : String(error ?? '')
	const message = rawMessage.replace(CONTROL_CHARS, ' ').slice(0, 300)
	return { name, code, message }
}
