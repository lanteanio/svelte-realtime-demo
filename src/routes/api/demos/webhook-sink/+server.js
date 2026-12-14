/**
 * POST /api/demos/webhook-sink - the receiving end of the
 * /demos/outbound-webhooks delivery pipeline.
 *
 * Plays the "partner API" role for `live.webhooks.outbound`: reads the raw
 * body (bounded to MAX_BODY_BYTES), verifies the HMAC-SHA256 signature against
 * the shared secret, and records a bounded receipt summary in Redis.
 *
 * Per-source rate limiting, a 16 KiB body cap, and 128-char field caps prevent
 * unauthenticated HTTP floods from amplifying Redis list memory.
 */

import { json } from '@sveltejs/kit'
import { verifyWebhookSignature } from 'svelte-adapter-uws/plugins/webhooks'
import { redis } from '$lib/server/redis'

const RECEIPTS_KEY = 'demos:outbound:receipts'
const RECEIPTS_MAX = 30
const MAX_BODY_BYTES = 16 * 1024
const MAX_FIELD_LEN = 128
const RATE_WINDOW_MS = 10_000
const RATE_MAX_REQUESTS = 60
const RATE_BUCKETS_MAX = 1024

const WEBHOOK_SECRET = process.env.DEMO_OUTBOUND_WEBHOOK_SECRET || 'demo-outbound-secret'

/** @type {Map<string, { count: number, resetAt: number }>} */
const rateBuckets = new Map()

/** @param {string} key @param {number} now */
function consumeSinkRate(key, now) {
	const existing = rateBuckets.get(key)
	if (!existing || existing.resetAt <= now) {
		if (!existing && rateBuckets.size >= RATE_BUCKETS_MAX) {
			const oldest = rateBuckets.keys().next().value
			if (oldest !== undefined) rateBuckets.delete(oldest)
		}
		rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS })
		return { allowed: true, retryAfter: 0 }
	}
	if (existing.count >= RATE_MAX_REQUESTS) {
		return { allowed: false, retryAfter: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) }
	}
	existing.count++
	return { allowed: true, retryAfter: 0 }
}

/** @param {unknown} value */
function boundedString(value) {
	if (typeof value !== 'string') return null
	return value.length > MAX_FIELD_LEN ? value.slice(0, MAX_FIELD_LEN) : value
}

/** @param {Request} request @param {number} limit */
async function readBoundedBody(request, limit) {
	const contentLength = Number(request.headers.get('content-length'))
	if (Number.isFinite(contentLength) && contentLength > limit) return null
	const reader = request.body?.getReader?.()
	if (!reader) {
		const raw = await request.arrayBuffer()
		return raw.byteLength > limit ? null : raw
	}
	/** @type {Uint8Array[]} */
	const chunks = []
	let total = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		total += value.byteLength
		if (total > limit) {
			await reader.cancel().catch(() => {})
			return null
		}
		chunks.push(value)
	}
	const combined = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		combined.set(chunk, offset)
		offset += chunk.byteLength
	}
	return combined.buffer
}

export async function POST({ request, getClientAddress }) {
	let sourceKey = 'unknown'
	try {
		sourceKey = getClientAddress() || 'unknown'
	} catch { /* non-socket request */ }
	const rate = consumeSinkRate(sourceKey, Date.now())
	if (!rate.allowed) {
		return json(
			{ ok: false, reason: 'rate limit exceeded' },
			{ status: 429, headers: { 'retry-after': String(rate.retryAfter) } }
		)
	}

	const rawBody = await readBoundedBody(request, MAX_BODY_BYTES)
	if (rawBody === null) {
		return json({ ok: false, reason: 'payload too large' }, { status: 413 })
	}

	// The signature covers the exact bytes the sender shipped, so hand
	// the verifier the raw buffer and decode for JSON only afterwards.
	const sigValid = verifyWebhookSignature(Object.fromEntries(request.headers), rawBody, {
		secret: WEBHOOK_SECRET
	})
	const idempotencyKey = boundedString(request.headers.get('idempotency-key'))

	const body = Buffer.from(rawBody).toString('utf8')
	let payload = null
	try { payload = JSON.parse(body) } catch { /* non-JSON body: receipt records nulls */ }
	const failRequested = payload?.data?.mode === 'fail'

	// Body summary only - the receipt list is page-rendered, so keep it
	// to bounded fields rather than mirroring arbitrary payloads.
	const receipt = {
		at: Date.now(),
		event: boundedString(payload?.event),
		orderId: boundedString(payload?.data?.id),
		mode: failRequested ? 'fail' : 'ok',
		idempotencyKey,
		sigValid,
		status: failRequested ? 500 : 200
	}
	try {
		const pipeline = redis.redis.multi()
		pipeline.lpush(RECEIPTS_KEY, JSON.stringify(receipt))
		pipeline.ltrim(RECEIPTS_KEY, 0, RECEIPTS_MAX - 1)
		await pipeline.exec()
	} catch { /* Redis blip: the delivery outcome below stays honest */ }

	if (failRequested) {
		return json({ ok: false, reason: 'simulated receiver outage' }, { status: 500 })
	}
	return json({ ok: true })
}
