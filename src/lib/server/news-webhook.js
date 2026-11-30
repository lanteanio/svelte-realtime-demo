import { readBoundedText } from './bounded-request-text.js'

/** Reserve a worker slot before asking Redis. A slow admission decision or
 * body stream can hold only the explicitly configured number of requests. */
export function createNewsPost({ take, handle, limit, maxInFlight, observe }) {
	let active = 0

	function reply(status, body = '', headers = {}) {
		observe(status)
		return new Response(body, { status, headers })
	}

	return async ({ request, platform }) => {
		if (active >= maxInFlight) return reply(429, 'Newsroom is busy', { 'retry-after': '1' })
		active++
		try {
			if (!await take()) return reply(429, 'Newsroom request budget exhausted', { 'retry-after': '60' })
			let body
			try { body = await readBoundedText(request, limit) }
			catch (cause) { return reply(cause instanceof RangeError ? 413 : 400) }

			const result = await handle({ body, headers: Object.fromEntries(request.headers), platform })
			return reply(result.status, result.body ?? '')
		} catch { return reply(503, 'Newsroom temporarily unavailable') }
		finally { active-- }
	}
}
