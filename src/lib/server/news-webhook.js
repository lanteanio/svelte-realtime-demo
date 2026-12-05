import { readBoundedText } from './bounded-request-text.js'
import { NEWS_PUBLISH_SOURCE, NewsPublishLimitError } from './news-stories.js'
import { sourceAddressBucket } from './rpc-budget-key.js'

/**
 * Reserve worker and network slots before reading the body or asking Redis.
 *
 * Verify the signed request before touching the shared publish budget so
 * unsigned, forged, or expired posts spend only their own per-source invalid
 * allowance and cannot starve legitimate publishes.
 */
export function createNewsPost({ verify, takeInvalid, sourceKey, handle, limit, bodyDeadlineMs, maxInFlight, maxInFlightPerSource, observe }) {
	if (typeof verify !== 'function') throw new TypeError('verify function required')
	let active = 0
	const activeBySource = new Map()

	function reply(status, body = '', headers = {}) {
		observe(status)
		return new Response(body, { status, headers })
	}

	async function invalid(address, status, body) {
		if (!await takeInvalid(await sourceKey(address))) {
			return reply(429, 'Too many invalid newsroom requests', { 'retry-after': '60' })
		}
		return reply(status, body)
	}

	return async (event) => {
		const { request, platform } = event
		if (active >= maxInFlight) return reply(429, 'Newsroom is busy', { 'retry-after': '1' })
		let address = ''
		try { address = event.getClientAddress() } catch { /* use the shared unknown source */ }
		const bucket = sourceAddressBucket(address)
		const sourceActive = activeBySource.get(bucket) ?? 0
		if (sourceActive >= maxInFlightPerSource) {
			return reply(429, 'Your network has too many pending newsroom requests', { 'retry-after': '1' })
		}
		active++
		activeBySource.set(bucket, sourceActive + 1)
		try {
			let body
			try { body = await readBoundedText(request, limit, bodyDeadlineMs) }
			catch (cause) {
				if (cause instanceof RangeError) return reply(413)
				if (cause?.name === 'TimeoutError') return await invalid(address, 408, '')
				return reply(400)
			}

			const headers = Object.fromEntries(request.headers)
			try { await verify({ body, headers }) }
			catch { return await invalid(address, 400, 'Verification failed') }

			Object.defineProperty(headers, NEWS_PUBLISH_SOURCE, { value: await sourceKey(address) })
			const result = await handle({ body, headers, platform })
			return reply(result.status, result.body ?? '')
		} catch (error) {
			if (error instanceof NewsPublishLimitError) return reply(429, error.message, { 'retry-after': '60' })
			return reply(503, 'Newsroom temporarily unavailable')
		} finally {
			active--
			const remaining = activeBySource.get(bucket) - 1
			if (remaining === 0) activeBySource.delete(bucket)
			else activeBySource.set(bucket, remaining)
		}
	}
}
