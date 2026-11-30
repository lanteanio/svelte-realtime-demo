/**
 * The /demos/news story list and the receipts that make each signed
 * webhook body count once.
 *
 * A signed body names a story id and the time it was signed. The webhook
 * accepts it only inside NEWS_LIMITS.windowMs of that time, and the append
 * script records the id as received in the same call that appends the
 * story, so a replay of the same body inside the window adds nothing and
 * one outside it fails verification. The same script trims the list to
 * NEWS_LIMITS.stories and returns what it dropped, so the list is never
 * over its cap, not even for a moment between two calls.
 *
 * No `$lib` imports: the Redis integration suite runs this module directly.
 */

export const NEWS_LIMITS = Object.freeze({
	stories: 24,
	/** How long after signing a webhook body is accepted. */
	windowMs: 5 * 60 * 1000,
	/** How far ahead of this clock a signing time may be. */
	skewMs: 60 * 1000
})

// KEYS: stories list, receipts (ZSET id -> time received).
// ARGV: now (ms), story id, story JSON, story cap, receipt lifetime (ms).
// Returns nil for an id already received, else the stories the cap dropped.
export const APPEND_STORY = `
local now = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now - tonumber(ARGV[5]))
if redis.call('ZSCORE', KEYS[2], ARGV[2]) then return false end
redis.call('ZADD', KEYS[2], now, ARGV[2])
redis.call('PEXPIRE', KEYS[2], ARGV[5])
redis.call('RPUSH', KEYS[1], ARGV[3])
local dropped = {}
while redis.call('LLEN', KEYS[1]) > tonumber(ARGV[4]) do
	table.insert(dropped, redis.call('LPOP', KEYS[1]))
end
return dropped
`

// KEYS[1] stories list. ARGV: story cap. Returns what it dropped.
export const TRIM_STORIES = `
local dropped = {}
while redis.call('LLEN', KEYS[1]) > tonumber(ARGV[1]) do
	table.insert(dropped, redis.call('LPOP', KEYS[1]))
end
return dropped
`

/**
 * Whether a signing time is inside the acceptance window.
 * @param {unknown} signedAt  the body's ISO timestamp
 */
export function signedRecently(signedAt, now = Date.now(), limits = NEWS_LIMITS) {
	const at = typeof signedAt === 'string' ? Date.parse(signedAt) : Number.NaN
	return Number.isFinite(at) && at <= now + limits.skewMs && now - at <= limits.windowMs
}

/**
 * @param {import('ioredis').Redis} client
 * @param {{ stories: string, receipts: string }} keys
 */
export function createNewsStories(client, keys, limits = NEWS_LIMITS) {
	// A receipt has to outlive the window plus the skew, or a body signed
	// slightly ahead could be replayed once its receipt had gone.
	const receiptMs = limits.windowMs + 2 * limits.skewMs
	return {
		/**
		 * Append a story once per id. Resolves null when the id was already
		 * received, else the serialized stories the cap dropped.
		 */
		async append(story, now = Date.now()) {
			return /** @type {string[] | null} */ (await client.eval(APPEND_STORY, 2, keys.stories, keys.receipts,
				now, story.id, JSON.stringify(story), limits.stories, receiptMs))
		},
		/** Trim the list to the cap; resolves the serialized stories dropped. */
		async trim() {
			return /** @type {string[]} */ (await client.eval(TRIM_STORIES, 1, keys.stories, limits.stories))
		}
	}
}
