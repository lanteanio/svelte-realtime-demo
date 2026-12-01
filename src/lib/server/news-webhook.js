import { readBoundedText } from './bounded-request-text.js'

/**
 * Reserve a worker slot before reading the body or asking Redis. A slow
 * admission decision or body stream can hold only `maxInFlight` requests.
 *
 * Verify the signed request before touching the shared publish budget so
 * unsigned, forged, or expired posts spend only their own per-source invalid
 * allowance and cannot starve legitimate publishes.
 */
export function createNewsPost({ verify, take, takeInvalid, sourceKey = async (_event) => 'unknown', handle, limit, maxInFlight, observe }) {
	if (typeof verify !== 'function') throw new TypeError('verify function required')
	let active = 0

	function reply(status, body = '', headers = {}) {
		observe(status)
		return new Response(body, { status, headers })
	}

	return async (event) => {
		const { request, platform } = event
		if (active >= maxInFlight) return reply(429, 'Newsroom is busy', { 'retry-after': '1' })
		active++
		try {
			let body
			try { body = await readBoundedText(request, limit) }
			catch (cause) { return reply(cause instanceof RangeError ? 413 : 400) }

			const headers = Object.fromEntries(request.headers)
			let verified = false
			try {
				await verify({ body, headers })
				verified = true
			} catch {
				verified = false
			}

			if (!verified) {
				const source = await sourceKey(event)
				if (!await takeInvalid(source)) {
					return reply(429, 'Too many invalid newsroom requests', { 'retry-after': '60' })
				}
				return reply(400, 'Verification failed')
			}

			if (!await take()) return reply(429, 'Newsroom request budget exhausted', { 'retry-after': '60' })

			const result = await handle({ body, headers, platform })
			return reply(result.status, result.body ?? '')
		} catch { return reply(503, 'Newsroom temporarily unavailable') }
		finally { active-- }
	}
}
