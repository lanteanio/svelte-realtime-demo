import { createHmac, timingSafeEqual } from 'node:crypto'
import { signedRecently } from './news-stories.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * HMAC secret. Real deployments must override with DEMO_NEWS_WEBHOOK_SECRET.
 * Dev defaults to a hard-coded value so a fresh checkout works without env
 * setup; in production the fallback is fail-closed because shipping a known
 * static secret means any attacker can forge `created` stories.
 */
const WEBHOOK_SECRET = (() => {
	const fromEnv = process.env.DEMO_NEWS_WEBHOOK_SECRET
	if (fromEnv) return fromEnv
	if (process.env.NODE_ENV === 'production') {
		throw new Error(
			'DEMO_NEWS_WEBHOOK_SECRET must be set in production. The demo\'s ' +
			'static fallback is unsafe outside dev because it is checked into ' +
			'the repo - anyone could forge webhook events.'
		)
	}
	return 'demo-news-secret'
})()

export function signNewsBody(body) {
	return createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')
}

/**
 * Pure HMAC, timestamp, and UUID verification shared between route admission
 * (before touching the shared publish budget) and live.webhook.
 */
export function verifyNewsRequest({ body, headers }) {
	const sig = headers['x-news-signature']
	if (typeof sig !== 'string' || sig.length === 0) {
		throw new Error('missing x-news-signature header')
	}
	const expected = signNewsBody(body)
	// timingSafeEqual requires equal-length buffers; mismatch on length
	// is itself a signature failure so we short-circuit before the
	// constant-time compare.
	if (!/^[a-f0-9]{64}$/.test(sig)) throw new Error('invalid signature')
	const a = Buffer.from(sig, 'utf8')
	const b = Buffer.from(expected, 'utf8')
	if (!timingSafeEqual(a, b)) throw new Error('invalid signature')
	const payload = JSON.parse(body)
	// The signature never expires, so the body has to: it is accepted only
	// within NEWS_LIMITS.windowMs of signing, and the append records its id
	// so a replay inside that window adds nothing.
	if (!signedRecently(payload?.publishedAt)) throw new Error('signed body expired')
	if (typeof payload?.id !== 'string' || !UUID_RE.test(payload.id)) throw new Error('story id required')
	return payload
}
