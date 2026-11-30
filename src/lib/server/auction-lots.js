/**
 * Active auction lots for /demos/auctions and the per-seller cap on them.
 *
 * Each seller has a reservation set: one entry per active lot, scored by
 * the time by which that lot must have settled. Listing a lot counts the
 * seller's live reservations and writes both the lot and its reservation
 * in one script, so concurrent listings from one seller, on any number of
 * replicas, cannot pass the count together. Settling removes the lot and
 * its reservation in one script too. A reservation whose settle time has
 * passed no longer counts, so a run that died with its replica frees the
 * seller's slot on its own.
 *
 * No `$lib` imports: the Redis integration suite runs this module directly.
 */

export const AUCTION_LIMITS = Object.freeze({ activePerSeller: 3 })

const ACTIVE_KEY = 'demos:auctions:active'
const sellerKey = (sellerId) => `demos:auctions:seller:${sellerId}`

export function forgetSeller(client, userId) {
	return client.del(sellerKey(userId))
}

// KEYS: active lots, seller reservations. ARGV: now (ms), lot id, lot JSON,
// per-seller cap, settle-by (ms).
export const LIST_LOT = `
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[1])
if redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[4]) then return 0 end
redis.call('HSET', KEYS[1], ARGV[2], ARGV[3])
redis.call('ZADD', KEYS[2], ARGV[5], ARGV[2])
local latest = redis.call('ZRANGE', KEYS[2], -1, -1, 'WITHSCORES')
redis.call('PEXPIREAT', KEYS[2], latest[2])
return 1
`

// KEYS[1] active lots. ARGV: lot id, lot JSON. Rewrites a lot only while it
// is active, so a bid that lands after the lot settled cannot bring it back.
export const UPDATE_LOT = `
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 then return 0 end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
return 1
`

// KEYS: active lots, seller reservations. ARGV: lot id. Returns 1 when the
// lot was still active.
export const SETTLE_LOT = `
redis.call('ZREM', KEYS[2], ARGV[1])
return redis.call('HDEL', KEYS[1], ARGV[1])
`

/**
 * @param {import('ioredis').Redis} client
 */
export function createAuctionLots(client, limits = AUCTION_LIMITS) {
	return {
		/**
		 * List a lot if its seller has a free slot. `settleBy` is the time
		 * (ms) by which the lot's run will have removed it. Resolves false
		 * when the seller already has the most active lots allowed.
		 */
		async list(lot, settleBy, now = Date.now()) {
			const listed = await client.eval(LIST_LOT, 2, ACTIVE_KEY, sellerKey(lot.sellerId),
				now, lot.id, JSON.stringify(lot), limits.activePerSeller, settleBy)
			return listed === 1
		},
		/** Store a lot's new state if it is still active; resolves whether it was. */
		async update(lot) {
			return (await client.eval(UPDATE_LOT, 1, ACTIVE_KEY, lot.id, JSON.stringify(lot))) === 1
		},
		/** Remove a lot and its seller's reservation; resolves whether it was active. */
		async settle(lot) {
			return (await client.eval(SETTLE_LOT, 2, ACTIVE_KEY, sellerKey(lot.sellerId), lot.id)) === 1
		}
	}
}
