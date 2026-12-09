// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/privacy - k-anonymity + differential privacy on aggregates.
 *
 * The pitch: a "team mood" average, published twice from the same
 * source events. The RAW aggregate moves on every submission and shows
 * exact values. The PROTECTED aggregate declares `privacy: { k: 3,
 * strategy: 'hybrid' }`: it does not publish until at least 3 DISTINCT
 * contributors have fed the current window, and when it does publish,
 * calibrated zero-mean Laplace noise rides every numeric field. Below
 * k the protected card simply does not move - suppression holds the
 * last published value rather than emitting a null or a marker,
 * because "the cohort just dropped below k" is itself the signal
 * k-anonymity exists to hide.
 *
 * Privacy is declaration-time: the raw-vs-protected comparison is two
 * aggregate exports over one source topic. Both compute the same
 * numeric values. The protected one marks released snapshots. The
 * raw aggregate exists here to make the difference visible.
 *
 * Both aggregates run a per-minute tumbling window ("round") instead
 * of the single-state form. Deliberate: a single-state aggregate's
 * contributor cohort never resets for the process lifetime, so on a
 * long-running deployment the k-gate would be permanently passed after
 * the third visitor ever and the held state - the whole point of the
 * demo - would never be seen again. A tumbling window re-earns its k
 * every minute (per the framework contract: each window has its own
 * cohort, and a fresh window draws fresh noise).
 *
 * Replicas must agree on the noise for a given release. The cluster
 * tests compare the numeric values observed from separate processes.
 *
 * The distinct-contributor hint on the page comes from a server-side
 * Redis set keyed by the current minute (self-expiring, never sent to
 * the wire as ids). The k-cohort itself is framework-internal; the
 * hint exists only because this demo deliberately exposes the raw side
 * for comparison.
 */

import { live, LiveError, publish } from 'svelte-realtime/server'
import { redis } from '$lib/server/redis'
import { TOPICS } from '$lib/server/topics'
import { ROUND_TTL_SECONDS, roundOf, roundSetKey } from '$lib/server/privacy-round'

const K = 3

// Preserve roundInfo's release indicator for older pages. The current page
// reads the marker on its own protected snapshot, including after a reconnect.
let everPublishedHere = false
export const observeReleasedMood = live.effect([TOPICS.demoPrivacyAggPrivate + ':round'], (event, value) => {
	if (event === 'set') everPublishedHere = value?.released === true
})

/**
 * Submit a mood score (1..5). Publishes into the source topic both
 * aggregates watch; the event carries the contributor identity for the
 * k-anonymity cohort. Clients never subscribe to the source topic -
 * only to the aggregate outputs - so the per-event userId stays
 * server-side.
 */
export const submitMood = live(async (ctx, score) => {
	const s = Number(score)
	if (!Number.isInteger(s) || s < 1 || s > 5) {
		throw new LiveError('VALIDATION', 'score must be an integer 1..5')
	}
	// Only the round hint uses this set. The aggregate enforces its own cohort.
	const key = roundSetKey(roundOf(Date.now()))
	await redis.redis.multi().sadd(key, ctx.user.id).expire(key, ROUND_TTL_SECONDS).exec()
	// Both aggregates watch the bare source topic; publish bare so tenant
	// writers feed the shared round alongside their contributor-set entry.
	publish(TOPICS.demoPrivacyMoods, 'submitted', { userId: ctx.user.id, score: s })
	return { ok: true }
})

/**
 * Distinct-contributor count for the current round, plus k and the
 * seconds until the round (and both windows) reset. Drives the "n of k
 * contributors" hint under the protected card.
 *
 * `roundId` names WHICH round the other three numbers describe. Everything
 * here is round-scoped, so a reading is only comparable to another reading
 * from the same round: across a tumble the counts restart from zero, and a
 * consumer holding two readings cannot otherwise tell that apart from a
 * count that went backwards. The id is the tumbling window index the
 * aggregates themselves use - both windows are `period: 'minute'`, which
 * anchors to the UTC minute boundary, the same instant this floor divides
 * on - so it identifies the aggregate window, not a parallel clock that
 * merely resembles it.
 *
 * One `now` feeds the id, the set read and the countdown. Sampling the
 * clock twice can straddle the boundary and report one round's id beside
 * the next round's remaining seconds, which is precisely the confusion the
 * id exists to remove.
 */
export const roundInfo = live(async () => {
	const now = Date.now()
	const minute = roundOf(now)
	const distinct = await redis.redis.scard(roundSetKey(minute))
	return {
		roundId: minute,
		distinct,
		k: K,
		everPublished: everPublishedHere,
		resetInSeconds: 60 - Math.floor((now / 1000) % 60)
	}
})

/**
 * Bring two SIMULATED contributors into the current round so a solo
 * visitor can reach the demo's payoff.
 *
 * Crossing k needs three DISTINCT contributors, and the page's only
 * previous remedy was "open two more browsers" - unreachable on a phone,
 * where incognito windows cannot share a screen, which is most of the
 * traffic this demo gets. These companions are not a shortcut around the
 * privacy layer: they publish ordinary 'submitted' events under their own
 * distinct ids, so the aggregate's own contributor rule counts them and
 * the protected output crosses k through exactly the mechanism the page
 * is teaching. Nothing about the k gate, the noise, or the hold is
 * bypassed - the visitor is simply no longer required to own three
 * devices to watch it work.
 *
 * The ids are round-scoped and openly synthetic so they can never be
 * mistaken for people, and the page labels the control as simulated.
 */
export const inviteCompanions = live(async (ctx) => {
	const minute = roundOf(Date.now())
	const key = roundSetKey(minute)
	const companions = [
		{ userId: `demo-companion-a:${minute}`, score: 4 },
		{ userId: `demo-companion-b:${minute}`, score: 2 }
	]
	const tx = redis.redis.multi()
	for (const c of companions) tx.sadd(key, c.userId)
	tx.expire(key, ROUND_TTL_SECONDS)
	tx.scard(key)
	const results = await tx.exec()
	const distinct = Number(results?.[results.length - 1]?.[1] ?? 0)
	for (const c of companions) {
		publish(TOPICS.demoPrivacyMoods, 'submitted', { userId: c.userId, score: c.score })
	}
	return { added: companions.length, distinct }
})

/**
 * Shared reducer shape for both aggregates. A factory (not a shared
 * object) so each aggregate owns its own config instance.
 */
function moodReducers() {
	return {
		sum: {
			init: () => 0,
			reduce: (acc, event, data) => event === 'submitted' ? acc + data.score : acc
		},
		n: {
			init: () => 0,
			reduce: (acc, event) => event === 'submitted' ? acc + 1 : acc
		},
		avg: {
			compute: (state) => state.n > 0 ? state.sum / state.n : 0
		}
	}
}

/**
 * RAW: exact values, publishes on every submission. Exists only so the
 * page can show what the protected aggregate is hiding.
 */
export const rawMood = live.aggregate(TOPICS.demoPrivacyMoods, moodReducers(), {
	topic: TOPICS.demoPrivacyAggRaw,
	forget: 'reset',
	windows: {
		round: { type: 'tumbling', period: 'minute' }
	}
})

/**
 * PROTECTED: same numeric reducers and window, with a privacy gate.
 * 'hybrid' = k-anonymity suppression AND differential-privacy noise:
 * held until >= 3 distinct contributors this round (a fresh subscriber
 * sees the held value too, never the live below-k state), then
 * published with Laplace noise at epsilon 1.0 on every numeric field.
 */
export const privateMood = live.aggregate(TOPICS.demoPrivacyMoods, {
	...moodReducers(),
	// Computed before noise, then suppressed or released with the entire value.
	// A pristine or erased seed is false. A released noisy zero is still true.
	released: { compute: (state) => state.n > 0 }
}, {
	topic: TOPICS.demoPrivacyAggPrivate,
	forget: 'reset',
	windows: {
		round: { type: 'tumbling', period: 'minute' }
	},
	privacy: {
		k: K,
		epsilon: 1.0,
		noise: 'laplace',
		strategy: 'hybrid',
		contributor: (d) => d.userId
	}
})
