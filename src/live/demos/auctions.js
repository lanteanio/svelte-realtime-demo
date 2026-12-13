// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/auctions: deadline-bounded parallel `live.push` collection.
 *
 * The pitch. Any user lists a lot (item, starting price, reserve,
 * duration). The server fans out one `live.push({ userId },
 * 'demos:auction:bid-request', lot, { timeoutMs })` per bidder. Each
 * bidder's tab pops a card with the lot info plus a live current top
 * bid (driven by the active-lots stream). They enter an amount and
 * click Bid (or Pass, or just let it time out). The push reply
 * resolves with `{ amount }` or
 * `{ pass: true }`. The server uses `Promise.allSettled` to wait for
 * every reply (or its timeout) by the deadline, then awards the lot
 * to the highest valid bid above the reserve.
 *
 * The headline primitive: live.push x N parallel + Promise.allSettled.
 * Spectator drama: each accepted bid triggers an immediate
 * `ctx.publish('updated', ...)` on the active-lots stream AND an HSET
 * on the cluster-shared lot record, so a spectator joining mid-auction
 * on any replica sees the bids-so-far via the loader (not just live
 * events arriving after their subscribe).
 *
 * Storage is cluster-shared via Redis (HASH for active lots, LIST for
 * recent results). The per-seller active-lot cap is a reservation set per
 * seller in $lib/server/auction-lots, checked and written in the same
 * script that lists the lot, so neither concurrent calls nor hopping
 * between replicas get a seller past it.
 */

import { live, LiveError } from 'svelte-realtime/server'
import { TOPICS } from '$lib/server/topics'
import { galleryPresence, redis } from '$lib/server/redis'
import { isRedisAdmissionUnavailable, REDIS_BREAKER_RESET_MS } from '$lib/server/redis-breakers'
import { readRedisSnapshot } from '$lib/server/redis-snapshot'
import { AUCTION_LIMITS, createAuctionLots } from '$lib/server/auction-lots'
import { publishToEveryScope } from '$lib/server/tenants'

const PUSH_EVENT = 'demos:auction:bid-request'

const MAX_ITEM_LEN = 60
const MAX_PRICE = 1_000_000
const MIN_DURATION_SEC = 3
const MAX_DURATION_SEC = 30
const MAX_RECIPIENTS = 50
const MAX_ACTIVE_PER_SELLER = AUCTION_LIMITS.activePerSeller
const RECENT_CAP = 30
const PUSH_GRACE_MS = 1500
// A run settles its lot right after the deadline plus the push grace. A
// reservation that outlives this margin past that point belongs to a run
// that died, and stops counting against its seller.
const SETTLE_MARGIN_MS = 30_000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

const ACTIVE_KEY = 'demos:auctions:active'

let activeLots = null
function lots() {
	activeLots ??= createAuctionLots(redis.redis)
	return activeLots
}
const RECENT_KEY = 'demos:auctions:recent'

function publicLot(lot) {
	return {
		id: lot.id,
		item: lot.item,
		sellerId: lot.sellerId,
		sellerName: lot.sellerName,
		sellerColor: lot.sellerColor,
		startingPrice: lot.startingPrice,
		reservePrice: lot.reservePrice,
		durationSec: lot.durationSec,
		startedAt: lot.startedAt,
		deadlineAt: lot.deadlineAt,
		recipientCount: lot.recipientCount,
		rosterChanged: lot.rosterChanged,
		unanswered: lot.unanswered,
		bids: lot.bids.slice()
	}
}

async function listActive() {
	const raws = await redis.redis.hvals(ACTIVE_KEY)
	const out = []
	for (const raw of raws) {
		try { out.push(JSON.parse(raw)) } catch { /* skip corrupt */ }
	}
	return out
}

async function listRecent() {
	const raws = await redis.redis.lrange(RECENT_KEY, 0, -1)
	const out = []
	for (const raw of raws) {
		try { out.push(JSON.parse(raw)) } catch { /* skip corrupt */ }
	}
	return out
}

async function archive(lot, status, winner, soldPrice, ctx) {
	const record = {
		...publicLot(lot),
		closedAt: Date.now(),
		status,
		winnerId: winner?.id ?? null,
		winnerName: winner?.name ?? null,
		winnerColor: winner?.color ?? null,
		soldPrice
	}
	const raw = JSON.stringify(record)
	// LPUSH puts newest first; LTRIM bounds the list at RECENT_CAP.
	// LRANGE(RECENT_CAP, -1) captures any entries the subsequent LTRIM
	// will drop so subscribers see a 'deleted' event per evicted record.
	const pipeline = redis.redis.multi()
	pipeline.lpush(RECENT_KEY, raw)
	pipeline.lrange(RECENT_KEY, RECENT_CAP, -1)
	pipeline.ltrim(RECENT_KEY, 0, RECENT_CAP - 1)
	const results = await pipeline.exec()
	const evicted = /** @type {string[]} */ (results?.[1]?.[1] ?? [])
	for (const evictedRaw of evicted) {
		try {
			const dropped = JSON.parse(evictedRaw)
			publishToEveryScope(ctx, TOPICS.demoAuctionsRecent, 'deleted', { id: dropped.id })
		} catch { /* corrupt entry already gone */ }
	}
	publishToEveryScope(ctx, TOPICS.demoAuctionsRecent, 'created', record)
}

function sanitizeName(s) {
	return typeof s === 'string' && s.length > 0 ? s.slice(0, 40) : '(unknown)'
}

function sanitizeColor(s) {
	return typeof s === 'string' && HEX_COLOR_RE.test(s) ? s : '#888888'
}

/**
 * Page-load probe. Mirrors the my{Foo}State convention so the page
 * renders caps and the push event name without hard-coding them.
 */
export const myAuctionsState = live(async () => ({
	serverTime: await lots().time(),
	maxItemLen: MAX_ITEM_LEN,
	maxPrice: MAX_PRICE,
	minDurationSec: MIN_DURATION_SEC,
	maxDurationSec: MAX_DURATION_SEC,
	maxRecipients: MAX_RECIPIENTS,
	maxActivePerSeller: MAX_ACTIVE_PER_SELLER,
	pushEvent: PUSH_EVENT
}))

/**
 * Collect bids for one lot and settle it. Runs DETACHED from the RPC
 * that listed the lot: fans out one `live.push` per recipient, each
 * accepted bid is appended to lot.bids, HSET back to the cluster-shared
 * lot record, and a fresh 'updated' event is published immediately,
 * driving the live race. After Promise.allSettled (every reply has
 * resolved, passed, or timed out) and the listed duration has elapsed,
 * the highest bid above reserve wins; otherwise no-sale. The lot is
 * removed from active and archived to the recent stream, which is how
 * every participant - the seller included - learns the outcome.
 *
 * Publication can continue after the listing RPC returns. Each change
 * reaches the public gallery and both tenant scopes.
 */
async function runAuction(ctx, lot, recipientIds, bidders) {
	const { id, startingPrice, reservePrice } = lot
	const remainingMs = Math.max(0, lot.deadlineAt - await lots().time())
	const finishAt = performance.now() + remainingMs
	const timeoutMs = remainingMs + PUSH_GRACE_MS
	const payload = { ...publicLot(lot), remainingMs }

	await Promise.allSettled(recipientIds.map(async (toUserId) => {
		let reply
		try {
			reply = await live.push({ userId: toUserId }, PUSH_EVENT, { ...payload, bidderId: toUserId }, { timeoutMs })
		} catch {
			// Timeouts and disconnects leave the invitation unanswered.
		}
		if (!reply) {
			lot.unanswered++
			return
		}
		if (typeof reply !== 'object' || ('pass' in reply && reply.pass === true) || !('amount' in reply)) return
		const amount = Math.floor(Number(reply.amount))
		if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_PRICE) return
		if (amount < startingPrice) return
		lot.bids.push({
			bidderId: toUserId,
			bidderName: sanitizeName(bidders.get(toUserId)?.name),
			bidderColor: sanitizeColor(bidders.get(toUserId)?.color),
			amount,
			ts: Date.now()
		})
		// Persist the new bid so a spectator joining on another replica
		// sees the bids so far in the loader.
		if (await lots().update(publicLot(lot))) {
			publishToEveryScope(ctx, TOPICS.demoAuctionsActive, 'updated', publicLot(lot))
		}
	}))

	// Honor the listed duration as a minimum even when all replies land
	// early. Without this, a single-bidder reply collapses the lot in
	// milliseconds and reads visually as "click Bid = item sold." The
	// per-bid publication already fired inside the map, so spectators
	// keep watching the live waterfall + countdown while we wait here.
	const remaining = finishAt - performance.now()
	if (remaining > 0) {
		await new Promise((resolve) => setTimeout(resolve, remaining))
	}

	if (!await lots().settle(lot)) return
	publishToEveryScope(ctx, TOPICS.demoAuctionsActive, 'deleted', { id })

	if (lot.bids.length === 0) {
		await archive(lot, 'no-sale', null, null, ctx)
		return
	}

	const sorted = lot.bids.slice().sort((a, b) => b.amount - a.amount || a.ts - b.ts)
	const top = sorted[0]
	if (top.amount < reservePrice) {
		await archive(lot, 'no-sale', null, null, ctx)
		return
	}

	const winner = { id: top.bidderId, name: top.bidderName, color: top.bidderColor }
	await archive(lot, 'sold', winner, top.amount, ctx)
}

function announceExpired(ctx, id) {
	try { publishToEveryScope(ctx, TOPICS.demoAuctionsActive, 'deleted', { id }) }
	catch (error) { console.error('[auctions] cleanup publication failed', error?.name) }
}

async function releaseFailedLot(ctx, lot) {
	try {
		await lots().settle(lot)
		announceExpired(ctx, lot.id)
	} catch (error) {
		// Native expiry and the next cleanup pass cover a failed store write.
		console.error('[auctions] releasing failed lot', error?.name)
	}
}

// A surviving leader retires abandoned lots from already-open stream views.
export const expireAuctions = live.cron('* * * * * *', TOPICS.demoAuctionsActive, async (ctx) => {
	for (const id of await lots().maintain()) announceExpired(ctx, id)
})

/**
 * The headline RPC. Object-arg form:
 *
 *   createAuction({
 *     item: 'Vintage typewriter',
 *     startingPrice: 10,
 *     reservePrice: 25,
 *     durationSec: 8,
 *     recipientIds: ['uuid-of-bidder-a', 'uuid-of-bidder-b'],
 *     inviteOnline: true
 *   })
 *
 * Validates inputs, publishes the lot to the active-lots stream so
 * spectators see it appear, starts the bidding run in the background,
 * and returns `{ status: 'listed' }` IMMEDIATELY. It does not wait for
 * the auction: at the slider's maximum the collection needs
 * durationSec*1000 + PUSH_GRACE_MS to settle, which is longer than the
 * caller's own RPC timeout - an await here made the top of the slider
 * deterministically unusable, and every other value a spinner for its
 * whole duration. The outcome arrives where every other participant
 * already reads it: the lot leaves the active stream and lands on the
 * recent stream with its final status.
 *
 * The one case still answered synchronously is `no-bidders`: there is
 * no run to wait for, and the immediate final answer is what the empty
 * room deserves.
 */
export const createAuction = live(async (ctx, args) => {
	const sellerId = ctx.user?.id
	if (typeof sellerId !== 'string' || !UUID_RE.test(sellerId)) {
		throw new LiveError('VALIDATION', 'no identity')
	}
	const sellerName = sanitizeName(ctx.user?.name)
	const sellerColor = sanitizeColor(ctx.user?.color)

	const item = typeof args?.item === 'string' ? args.item.trim().slice(0, MAX_ITEM_LEN) : ''
	if (item.length === 0) throw new LiveError('VALIDATION', 'item required')

	const startingPrice = Math.floor(Number(args?.startingPrice))
	if (!Number.isFinite(startingPrice) || startingPrice < 0 || startingPrice > MAX_PRICE) {
		throw new LiveError('VALIDATION', 'startingPrice out of range')
	}

	const reservePrice = Math.floor(Number(args?.reservePrice))
	if (!Number.isFinite(reservePrice) || reservePrice < startingPrice || reservePrice > MAX_PRICE) {
		throw new LiveError('VALIDATION', 'reservePrice must be between startingPrice and the cap')
	}

	const durationSec = Math.floor(Number(args?.durationSec))
	if (!Number.isFinite(durationSec) || durationSec < MIN_DURATION_SEC || durationSec > MAX_DURATION_SEC) {
		throw new LiveError('VALIDATION', `durationSec must be ${MIN_DURATION_SEC}..${MAX_DURATION_SEC}`)
	}

	const rawIds = Array.isArray(args?.recipientIds) ? args.recipientIds : []
	const seen = new Set()
	for (const rid of rawIds) {
		if (typeof rid !== 'string' || !UUID_RE.test(rid)) continue
		if (rid === sellerId) continue
		seen.add(rid)
		if (seen.size >= MAX_RECIPIENTS) break
	}

	// The page invites everyone online up to the cap. Its IDs are a
	// preview. Callers naming specific bidders never invite substitutes.
	const selected = args?.inviteOnline === true ? undefined : [...seen]
	let users
	try {
		users = await galleryPresence.pushRecipients(sellerId, MAX_RECIPIENTS, selected)
	} catch (error) {
		// No lot has been reserved yet. A storage outage is safe to retry.
		if (!isRedisAdmissionUnavailable(error)) throw error
		throw new LiveError('SERVICE_UNAVAILABLE', 'The bidder list is temporarily unavailable.', { retryAfter: REDIS_BREAKER_RESET_MS })
	}
	const bidders = new Map(users.map(user => [user.id, user]))
	const recipientIds = [...bidders.keys()]
	const rosterChanged = seen.size !== bidders.size || recipientIds.some(id => !seen.has(id))
	const id = crypto.randomUUID()
	const startedAt = await lots().time()
	const deadlineAt = startedAt + durationSec * 1000
	const lot = {
		id,
		item,
		sellerId,
		sellerName,
		sellerColor,
		startingPrice,
		reservePrice,
		durationSec,
		startedAt,
		deadlineAt,
		recipientCount: recipientIds.length,
		rosterChanged,
		unanswered: 0,
		bids: []
	}

	const holdMs = durationSec * 1000 + PUSH_GRACE_MS + SETTLE_MARGIN_MS
	if (!(await lots().list(publicLot(lot), holdMs, id => announceExpired(ctx, id)))) {
		throw new LiveError('VALIDATION', `max ${MAX_ACTIVE_PER_SELLER} active lots per seller`)
	}
	try {
		publishToEveryScope(ctx, TOPICS.demoAuctionsActive, 'created', publicLot(lot))
		if (recipientIds.length === 0) {
			await lots().settle(lot)
			publishToEveryScope(ctx, TOPICS.demoAuctionsActive, 'deleted', { id })
			await archive(lot, 'no-bidders', null, null, ctx)
			return { ok: true, status: 'no-bidders', id, recipientCount: 0, rosterChanged, soldPrice: null, winnerId: null, winnerName: null }
		}
	} catch (error) {
		await releaseFailedLot(ctx, lot)
		throw error
	}

	runAuction(ctx, lot, recipientIds, bidders).catch(async (error) => {
		console.error('[auctions] bidding run failed', error?.name)
		await releaseFailedLot(ctx, lot)
	})

	return { ok: true, status: 'listed', id, deadlineAt, recipientCount: recipientIds.length, rosterChanged }
})

/**
 * Wipe the recent-results list. Active lots are intentionally NOT
 * purged: each has a bidding run awaiting Promise.allSettled over its
 * per-bidder live.push calls, and yanking the lot out from under those
 * awaiters would have the run settle a lot the world no longer shows.
 * Active lots already self-evict at their deadline (durationSec, max
 * MAX_DURATION_SEC = 30s), so the worst case is a 30s wait before
 * Redis drains itself.
 */
export async function purge(ctx) {
	const raws = await redis.redis.lrange(RECENT_KEY, 0, -1)
	await redis.redis.del(RECENT_KEY)
	for (const raw of raws) {
		try {
			const lot = JSON.parse(raw)
			publishToEveryScope(ctx, TOPICS.demoAuctionsRecent, 'deleted', { id: lot.id })
		} catch { /* corrupt entry already gone */ }
	}
	const activeCount = await redis.redis.hlen(ACTIVE_KEY)
	return { recent: raws.length, activeKept: activeCount }
}

/** Live stream of in-flight lots. */
export const activeAuctions = live.stream(
	TOPICS.demoAuctionsActive,
	() => readRedisSnapshot(listActive),
	{ merge: 'crud', key: 'id' }
)

/** Live stream of completed lots. Newest first; capped at RECENT_CAP. */
export const recentResults = live.stream(
	TOPICS.demoAuctionsRecent,
	() => readRedisSnapshot(listRecent),
	{ merge: 'crud', key: 'id' }
)
