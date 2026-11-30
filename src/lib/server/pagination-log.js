/**
 * The /demos/pagination log: the seeded entries at the head of one Redis
 * list, then the entries visitors append, oldest first.
 *
 * Appends keep at most PAGINATION_LOG_LIMITS.appended entries past the
 * seed: the append that goes over drops the oldest appended entry in the
 * same script and reports it, so subscribers can be told. The purge drops
 * every appended entry and reports exactly what it removed, also in one
 * script, so an append can never land between what it read and what it
 * trimmed.
 *
 * No `$lib` imports: the Redis integration suite runs this module directly.
 */

export const PAGINATION_LOG_LIMITS = Object.freeze({
	/** Entries the seed writes at the head of the list. */
	seeded: 200,
	/** Appended entries kept past the seed. */
	appended: 200
})

// A marker LREM can find: an index alone cannot remove from the middle of
// a list, so the slot is overwritten first and then removed by value.
// Entries are JSON objects, so a bare word never equals one.
const EVICTED = 'evicted-slot'

// KEYS: entries. ARGV: entry JSON, seeded count, appended cap.
export const APPEND_ENTRY = `
redis.call('RPUSH', KEYS[1], ARGV[1])
local seeded, cap = tonumber(ARGV[2]), tonumber(ARGV[3])
local evicted = {}
while redis.call('LLEN', KEYS[1]) > seeded + cap do
	table.insert(evicted, redis.call('LINDEX', KEYS[1], seeded))
	redis.call('LSET', KEYS[1], seeded, '${EVICTED}')
	redis.call('LREM', KEYS[1], 1, '${EVICTED}')
end
return evicted
`

// KEYS: entries. ARGV: seeded count. Returns the removed entries.
export const TRIM_APPENDED = `
local seeded = tonumber(ARGV[1])
local removed = redis.call('LRANGE', KEYS[1], seeded, -1)
redis.call('LTRIM', KEYS[1], 0, seeded - 1)
return removed
`

/**
 * @param {import('ioredis').Redis} client
 * @param {string} key
 */
export function createPaginationLog(client, key, limits = PAGINATION_LOG_LIMITS) {
	return {
		/** Append one serialized entry; resolves the entries the cap dropped. */
		async append(entry) {
			return /** @type {string[]} */ (await client.eval(APPEND_ENTRY, 1, key, entry, limits.seeded, limits.appended))
		},
		/** Remove every appended entry; resolves what was removed. */
		async trimAppended() {
			return /** @type {string[]} */ (await client.eval(TRIM_APPENDED, 1, key, limits.seeded))
		}
	}
}
