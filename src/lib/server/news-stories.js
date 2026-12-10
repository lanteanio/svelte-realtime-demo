/** Redis-backed storage shared by the newsroom webhook, snapshot and leader cron. */
export const NEWS_LIMITS = Object.freeze({
	stories: 24,
	storyBytes: 2048,
	trimBatch: 8,
	httpPerMinute: 120,
	publishPerSourcePerMinute: 12,
	invalidPerSourcePerMinute: 20,
	invalidSourcesPerMinute: 1024,
	// Sixteen address buckets at their full share are needed to fill a worker,
	// while two tabs or NAT neighbours can still publish at the same moment.
	httpInFlight: 32,
	httpInFlightPerSource: 2,
	bodyBytes: 4096,
	bodyDeadlineMs: 2000,
	windowMs: 5 * 60 * 1000,
	skewMs: 60 * 1000
})

export function signedRecently(signedAt, now = Date.now(), limits = NEWS_LIMITS) {
	const at = typeof signedAt === 'string' ? Date.parse(signedAt) : Number.NaN
	return Number.isFinite(at) && at <= now + limits.skewMs && now - at <= limits.windowMs
}

// The HTTP bridge sets this after verification. Incoming headers are strings.
export const NEWS_PUBLISH_SOURCE = Symbol('news publish source')

export class NewsPublishLimitError extends Error {}

// Per-source minute allowance for unsigned, forged, or expired requests.
// Uses Redis time so every replica shares the same window, prefixes source
// fields so no caller value can collide with 'window', and caps distinct
// tracked sources per minute without allocating fields on refusal.
const TAKE_INVALID = `
local time = redis.call('TIME')
local window = math.floor(tonumber(time[1]) / 60)
local previous = tonumber(redis.call('HGET', KEYS[1], 'window') or '-1')
local limit = tonumber(ARGV[2])
local maxSources = tonumber(ARGV[3])
local field = 's:' .. ARGV[1]
local used = 0
local tracked = 0
if previous == window then
	used = tonumber(redis.call('HGET', KEYS[1], field) or '0')
	tracked = math.max(0, redis.call('HLEN', KEYS[1]) - 1)
end
if used >= limit then return 0 end
if used == 0 and tracked >= maxSources then return 0 end
if previous ~= window then
	redis.call('UNLINK', KEYS[1])
	redis.call('HSET', KEYS[1], 'window', window)
end
redis.call('HINCRBY', KEYS[1], field, 1)
redis.call('EXPIRE', KEYS[1], 120)
return 1
`

// A legacy writer put the id first. Keep replies small even when a row
// exceeds the new byte limit. Normal rows retain their historical wire shape.
const LIST = `
local cap, bytes, batch = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local dropped = {}
local function report(raw)
	if #raw <= bytes then table.insert(dropped, raw); return end
	local id = string.match(string.sub(raw, 1, 128), '^{"id":"([%w%-]+)"')
	if id then table.insert(dropped, cjson.encode({id=id})) end
end
local function limitRows(capacity)
	local excess = math.max(0, redis.call('LLEN', KEYS[1]) - capacity)
	local n = math.min(batch, excess)
	for i = 1, n do report(redis.call('LPOP', KEYS[1])) end
	if excess > n then return false end
	-- At most one screen of rows remains. Retire oversized legacy entries
	-- before allowing an append, sharing the same deletion budget.
	local pos = 0
	while pos < redis.call('LLEN', KEYS[1]) do
		local raw = redis.call('LINDEX', KEYS[1], pos)
		if #raw > bytes then
			if n == batch then return false end
			report(raw)
			redis.call('LREM', KEYS[1], 1, raw)
			n = n + 1
		else pos = pos + 1 end
	end
	return true
end
`

const APPEND = LIST + `
local now, id, row, ttl = tonumber(ARGV[4]), ARGV[5], ARGV[6], tonumber(ARGV[7])
if #row > bytes then return redis.error_reply('news story exceeds byte limit') end
local cutoff = now - ttl
local score = redis.call('ZSCORE', KEYS[2], id)
if score and tonumber(score) > cutoff then return {'duplicate', dropped} end
local field = 's:' .. ARGV[8]
-- Older workers also spend the fleet counter during a rolling update.
local total = tonumber(redis.call('GET', KEYS[3]) or '0')
local used = total > 0 and tonumber(redis.call('HGET', KEYS[4], field) or '0') or 0
if total >= tonumber(ARGV[9]) then return {'fleet-full', dropped} end
if used >= tonumber(ARGV[10]) then return {'source-full', dropped} end
local expired = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', cutoff, 'LIMIT', 0, batch)
if #expired > 0 then redis.call('ZREM', KEYS[2], unpack(expired)) end
if not limitRows(cap - 1) then return {'busy', dropped} end
redis.call('ZADD', KEYS[2], now, id)
redis.call('PEXPIRE', KEYS[2], ttl)
redis.call('RPUSH', KEYS[1], row)
if redis.call('INCR', KEYS[3]) == 1 then
	redis.call('PEXPIRE', KEYS[3], 60000)
	redis.call('UNLINK', KEYS[4])
end
redis.call('HINCRBY', KEYS[4], field, 1)
redis.call('PEXPIRE', KEYS[4], redis.call('PTTL', KEYS[3]))
return {'appended', dropped}
`

const TRIM = LIST + `
limitRows(cap)
local now = redis.call('TIME')
redis.call('SET', KEYS[2], now[1])
return dropped
`

const SNAPSHOT = `
local result = {}
for _, raw in ipairs(redis.call('LRANGE', KEYS[1], -tonumber(ARGV[1]), -1)) do
	if #raw <= tonumber(ARGV[2]) then table.insert(result, raw) end
end
return result
`

// Original seeds were inserted together at the head. Only the capped tail
// was visible in a snapshot. Keep surviving seeds, restore any evicted
// canonical seeds passed in ARGV[4..], and unlink the physical legacy
// backlog in one call, keeping synchronous work bounded.
const PURGE = LIST + `
local size = redis.call('LLEN', KEYS[1])
local seeds, ids, seen, wasVisible = {}, {}, {}, {}
local function keep(raw)
	if #raw > bytes then return false end
	local ok, row = pcall(cjson.decode, raw)
	if not ok or type(row) ~= 'table' or row.source ~= 'seed' or type(row.id) ~= 'string' then return false end
	if not seen[row.id] then
		if #seeds >= cap then return false end
		table.insert(seeds, raw); table.insert(ids, row.id); seen[row.id] = true
	end
	return row.id
end
for _, raw in ipairs(redis.call('LRANGE', KEYS[1], 0, cap - 1)) do keep(raw) end
for _, raw in ipairs(redis.call('LRANGE', KEYS[1], -cap, -1)) do
	local id = keep(raw)
	if id then wasVisible[id] = true else report(raw) end
end
local surviving = #seeds
for i = 4, #ARGV do keep(ARGV[i]) end
local revealed = {}
for i, id in ipairs(ids) do
	if not wasVisible[id] then table.insert(revealed, seeds[i]) end
end
redis.call('UNLINK', KEYS[1])
if #seeds > 0 then redis.call('RPUSH', KEYS[1], unpack(seeds)) end
return {size - surviving, #seeds, dropped, revealed}
`

const SEED = `
if redis.call('EXISTS', KEYS[1]) == 0 and redis.call('EXISTS', KEYS[2]) == 0 then
	redis.call('RPUSH', KEYS[1], unpack(ARGV))
end
redis.call('SET', KEYS[2], '1')
`

const STATS = `
local rows = redis.call('LLEN', KEYS[1])
local last = redis.call('GET', KEYS[2])
local age = last and math.max(0, tonumber(redis.call('TIME')[1]) - tonumber(last)) or -1
return {rows, math.max(0, rows - tonumber(ARGV[1])), age}
`

export function createNewsStories(client, keys, limits = NEWS_LIMITS) {
	const common = [limits.stories, limits.storyBytes, limits.trimBatch]
	const receiptMs = limits.windowMs + 2 * limits.skewMs
	const lastCleanup = keys.stories + ':last-cleanup'
	return {
		async takeInvalid(source) {
			return (await client.eval(
				TAKE_INVALID,
				1,
				keys.stories + ':ingress-invalid',
				String(source || 'unknown'),
				limits.invalidPerSourcePerMinute,
				limits.invalidSourcesPerMinute
			)) === 1
		},
		async seed(guard, stories) {
			await client.eval(SEED, 2, keys.stories, guard, ...stories.map(story => JSON.stringify(story)))
		},
		async snapshot() {
			return client.eval(SNAPSHOT, 1, keys.stories, limits.stories, limits.storyBytes)
		},
		async append(story, source, now = Date.now()) {
			const [status, dropped] = await client.eval(APPEND, 4, keys.stories, keys.receipts, keys.stories + ':ingress', keys.stories + ':ingress-publish',
				...common, now, story.id, JSON.stringify(story), receiptMs, source, limits.httpPerMinute, limits.publishPerSourcePerMinute)
			return { status, dropped }
		},
		async trim() {
			return client.eval(TRIM, 2, keys.stories, lastCleanup, ...common)
		},
		async purge(defaultSeeds = []) {
			const [dropped, kept, visible, revealed] = await client.eval(
				PURGE,
				1,
				keys.stories,
				...common,
				...defaultSeeds.map(story => JSON.stringify(story))
			)
			return { dropped, kept, visible, revealed }
		},
		async stats() {
			const [rows, backlog, cleanupAge] = await client.eval(STATS, 2, keys.stories, lastCleanup, limits.stories)
			return { rows, backlog, cleanupAge }
		}
	}
}
