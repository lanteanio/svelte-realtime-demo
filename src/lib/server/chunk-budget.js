/**
 * A cluster-wide hourly budget of chunk store acquisitions for
 * /demos/upload.
 *
 * Every chunk an upload sends is looked up, and if new written, under its
 * own idempotency key that lives for an hour. The per-upload chunk cap
 * bounds one upload, but upload starts are only limited by the general
 * RPC budget, so the number of keys across uploads needs its own bound.
 * Every chunk that creates a key takes one unit from a budget kept per
 * clock hour in one Redis counter; a chunk the store already holds takes
 * none. A chunk refused for budget has its pending slot released, so it
 * leaves no key, and if that release fails the pending key expires with
 * the store's acquire lifetime. A chunk key lives one hour, so at most two
 * hours' budgets of keys exist at any time.
 *
 * No `$lib` imports: the Redis integration suite runs this module directly.
 */

export const CHUNK_BUDGET = Object.freeze({ perHour: 50_000 })

// KEYS[1] this hour's counter. ARGV: limit, counter lifetime (s). The
// counter gets its expiry in the same call that creates it.
export const TAKE_CHUNK = `
local used = redis.call('INCR', KEYS[1])
if used == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
if used > tonumber(ARGV[1]) then return 0 end
return 1
`

/**
 * @param {import('ioredis').Redis} client
 * @param {(hour: number) => string} keyFor  the counter key for an hour index
 */
export function createChunkBudget(client, keyFor, limits = CHUNK_BUDGET) {
	return {
		/** Take one unit of the current hour's budget; resolves false once it is spent. */
		async take(now = Date.now()) {
			const hour = Math.floor(now / 3_600_000)
			return (await client.eval(TAKE_CHUNK, 1, keyFor(hour), limits.perHour, 2 * 60 * 60)) === 1
		}
	}
}
