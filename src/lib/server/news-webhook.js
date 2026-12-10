import { readBoundedText } from './bounded-request-text.js'
import { NEWS_PUBLISH_SOURCE, NewsPublishLimitError } from './news-stories.js'
import { sourceAddressBucket } from './rpc-budget-key.js'

// How long a worker refuses an address bucket after Redis reports its invalid
// allowance spent. It matches the Retry-After sent with that refusal.
const SPENT_REFUSAL_MS = 60_000
// Every entry lives SPENT_REFUSAL_MS, so insertion order is expiry order and
// the oldest entry goes first when more buckets than this are refused at once.
const SPENT_BUCKETS_MAX = 4096

/**
 * Admit a newsroom webhook request into one of the worker's in-flight slots,
 * read its bounded body, verify it, and only then reach the publish budget.
 *
 * One address bucket holds at most maxInFlightPerSource of the worker's
 * maxInFlight slots, so it takes maxInFlight / maxInFlightPerSource buckets
 * to make the worker busy. A request that ends before verification succeeds
 * (body timed out, aborted, malformed or over the limit, or unsigned, forged
 * or expired) spends its source's per-minute invalid allowance instead of the
 * publish budget. Once Redis reports that allowance spent, this worker
 * refuses the bucket before reading its body for SPENT_REFUSAL_MS.
 */
export function createNewsPost({ verify, takeInvalid, sourceKey, handle, limit, bodyDeadlineMs, maxInFlight, maxInFlightPerSource, observe }) {
	for (const [name, value] of Object.entries({ verify, takeInvalid, sourceKey, handle, observe })) {
		if (typeof value !== 'function') throw new TypeError(`${name} function required`)
	}
	// An undefined bound compares false against every count and would admit everything.
	for (const [name, value] of Object.entries({ limit, bodyDeadlineMs, maxInFlight, maxInFlightPerSource })) {
		if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${name} must be a positive integer`)
	}
	let active = 0
	const activeBySource = new Map()
	const spentUntil = new Map()

	function reply(status, body = '', headers = {}) {
		observe(status)
		return new Response(body, { status, headers })
	}

	function refusedFor(bucket) {
		const until = spentUntil.get(bucket)
		if (until === undefined) return 0
		const left = until - Date.now()
		if (left > 0) return left
		spentUntil.delete(bucket)
		return 0
	}

	function markSpent(bucket) {
		const now = Date.now()
		for (const [key, until] of spentUntil) {
			if (until > now && spentUntil.size < SPENT_BUCKETS_MAX) break
			spentUntil.delete(key)
		}
		spentUntil.delete(bucket)
		spentUntil.set(bucket, now + SPENT_REFUSAL_MS)
	}

	function spentReply(ms) {
		return reply(429, 'Too many invalid newsroom requests', { 'retry-after': String(Math.ceil(ms / 1000)) })
	}

	async function invalid(address, bucket, status, body = '') {
		if (!await takeInvalid(await sourceKey(address))) {
			markSpent(bucket)
			return spentReply(SPENT_REFUSAL_MS)
		}
		return reply(status, body)
	}

	return async (event) => {
		const { request, platform } = event
		let address = ''
		try { address = event.getClientAddress() } catch { /* use the shared unknown source */ }
		const bucket = sourceAddressBucket(address)
		const refused = refusedFor(bucket)
		if (refused > 0) return spentReply(refused)
		if (active >= maxInFlight) return reply(429, 'Newsroom is busy', { 'retry-after': '1' })
		const sourceActive = activeBySource.get(bucket) ?? 0
		if (sourceActive >= maxInFlightPerSource) {
			return reply(429, 'Your network has too many pending newsroom requests', { 'retry-after': '1' })
		}
		// A declared oversize never holds a slot, so it costs no allowance.
		if (Number(request.headers.get('content-length')) > limit) return reply(413)
		active++
		activeBySource.set(bucket, sourceActive + 1)
		try {
			let body
			try { body = await readBoundedText(request, limit, bodyDeadlineMs) }
			catch (cause) {
				// The slot was held while this body was read, so every failed read
				// is charged, including a client that aborts before its deadline.
				if (cause instanceof RangeError) return await invalid(address, bucket, 413)
				if (cause?.name === 'TimeoutError') return await invalid(address, bucket, 408)
				return await invalid(address, bucket, 400)
			}

			const headers = Object.fromEntries(request.headers)
			try { await verify({ body, headers }) }
			catch { return await invalid(address, bucket, 400, 'Verification failed') }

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
