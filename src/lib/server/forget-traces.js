/**
 * The demo keeps one chronological list per identity. The shared indexes
 * record its first-write deadline and the serialized bytes charged to it.
 * All admissions, expirations and erasures update those indexes in Redis.
 */
export const TRACE_TTL_SECONDS = 3600
export const TRACE_LIMITS = Object.freeze({
	rows: 96, bytes: 8192, users: 256, perSourceUsers: 16, fleetBytes: 1024 * 1024, lifetimeMs: TRACE_TTL_SECONDS * 1000
})
const PREFIX = 'demos:forget:'
export const traceLogKey = (userId) => PREFIX + 'log:' + userId

const LEDGER = `
local totals, sizes, expires, starts, sources, owners = KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5], KEYS[6]
local prefix = ARGV[1]
local rowCap, byteCap, userCap, fleetCap, lifetime, sourceCap = tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(ARGV[7])
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)

-- A Redis restart, selective key eviction or a missing index must trigger a
-- fresh adoption pass before a writer can reserve from an incomplete ledger.
local size = redis.call('HLEN', sizes)
local hasSourced = redis.call('HEXISTS', totals, 'sourced') == 1
local sourced = 0
if hasSourced then sourced = tonumber(redis.call('HGET', totals, 'sourced')) end
local sourceEntries = redis.call('HLEN', sources)
local ownerEntries = redis.call('HLEN', owners)
if redis.call('HEXISTS', totals, 'cursor') == 0 or redis.call('HEXISTS', totals, 'rows') == 0 or
	redis.call('HEXISTS', totals, 'bytes') == 0 or sourced == nil or sourced < 0 or
	size ~= redis.call('ZCARD', expires) or size ~= redis.call('ZCARD', starts) or
	(size == 0 and tonumber(redis.call('HGET', totals, 'rows')) ~= 0) or
	(not hasSourced and (ownerEntries > 0 or sourceEntries > 0)) or
	ownerEntries ~= sourced or (sourced > 0 and sourceEntries == 0) or
	(sourced == 0 and sourceEntries > 0) then
	redis.call('UNLINK', totals, sizes, expires, starts, sources, owners)
	redis.call('HSET', totals, 'cursor', '0', 'rows', 0, 'bytes', 0, 'sourced', 0)
elseif not hasSourced then
	redis.call('HSET', totals, 'sourced', 0)
end

local function usage(key)
	local value = redis.call('HGET', sizes, key)
	local src = redis.call('HGET', owners, key) or ''
	if not value then return 0, 0, nil, src end
	local rows, bytes, head = string.match(value, '^(%d+):(%d+):(%x+)$')
	return tonumber(rows), tonumber(bytes), head, src
end
local function claimSource(key, src)
	if src == '' then return end
	redis.call('HSET', owners, key, src)
	redis.call('HINCRBY', sources, 's:' .. src, 1)
	redis.call('HINCRBY', totals, 'sourced', 1)
end
local function releaseSource(key)
	local src = redis.call('HGET', owners, key)
	if not src or src == '' then return end
	redis.call('HDEL', owners, key)
	local left = redis.call('HINCRBY', sources, 's:' .. src, -1)
	if left <= 0 then redis.call('HDEL', sources, 's:' .. src) end
	local total = redis.call('HINCRBY', totals, 'sourced', -1)
	if total < 0 then redis.call('HSET', totals, 'sourced', 0) end
end
local function forgetUsage(key)
	local rows, bytes = usage(key)
	if rows > 0 then
		redis.call('HINCRBY', totals, 'rows', -rows)
		redis.call('HINCRBY', totals, 'bytes', -bytes)
	end
	releaseSource(key)
	redis.call('HDEL', sizes, key)
	redis.call('ZREM', expires, key)
	redis.call('ZREM', starts, key)
end
local function charge(key, rows, bytes, addedRows, addedBytes)
	local head = redis.sha1hex(redis.call('LINDEX', key, 0))
	redis.call('HSET', sizes, key, rows .. ':' .. bytes .. ':' .. head)
	redis.call('HINCRBY', totals, 'rows', addedRows)
	redis.call('HINCRBY', totals, 'bytes', addedBytes)
end
local function releaseExpired(key)
	local first = redis.call('LINDEX', key, 0)
	local _, _, head = usage(key)
	-- A rolling old worker may have removed and recreated this list.
	if first and head == redis.sha1hex(first) then redis.call('UNLINK', key) end
	forgetUsage(key)
end
local function expireSome()
	local due = redis.call('ZRANGEBYSCORE', expires, '-inf', now, 'LIMIT', 0, 16)
	for _, key in ipairs(due) do releaseExpired(key) end
	return #due
end
`

// Old workers used a sliding TTL without a per-visitor cap. Adopt only the
// bounded newest suffix, preserve the first row's absolute deadline and
// reclaim any discarded list asynchronously. Old writers only append.
const ADOPT = `
local function adopt(key)
	local n = redis.call('LLEN', key)
	local known, _, head, prevSrc = usage(key)
	if n == 0 then
		if known > 0 or prevSrc ~= '' then forgetUsage(key) end
		return
	end
	local first = redis.call('LINDEX', key, 0)
	local sameLog = head == redis.sha1hex(first)
	local previousStart = sameLog and tonumber(redis.call('ZSCORE', starts, key))
	local previousDeadline = sameLog and tonumber(redis.call('ZSCORE', expires, key))
	local ttl = redis.call('PTTL', key)
	if sameLog and known == n then
		if ttl < 0 or now + ttl > previousDeadline then redis.call('PEXPIREAT', key, previousDeadline) end
		return
	end
	local keepSrc = sameLog and prevSrc or ''
	forgetUsage(key)
	local born = previousStart or now
	if not previousStart and first and #first <= byteCap then
		local ok, row = pcall(cjson.decode, first)
		if ok and type(row) == 'table' and type(row.ts) == 'number' then born = math.min(now, math.floor(row.ts)) end
	end
	local deadline = math.min(previousDeadline or now + lifetime, born + lifetime)
	if ttl >= 0 then deadline = math.min(deadline, now + ttl) end
	if deadline <= now or redis.call('ZCARD', expires) >= userCap then
		redis.call('UNLINK', key)
		return
	end
	local tail = redis.call('LRANGE', key, -rowCap, -1)
	local free = fleetCap - tonumber(redis.call('HGET', totals, 'bytes') or '0')
	local bytes, start = 0, #tail + 1
	while start > 1 and bytes + #tail[start-1] <= math.min(free, byteCap) do
		start = start - 1
		bytes = bytes + #tail[start]
	end
	local keep = #tail - start + 1
	if keep ~= n then
		redis.call('UNLINK', key)
		if keep > 0 then redis.call('RPUSH', key, unpack(tail, start, #tail)) end
	end
	if keep == 0 then return end
	redis.call('PEXPIREAT', key, deadline)
	redis.call('ZADD', expires, deadline, key)
	redis.call('ZADD', starts, born, key)
	claimSource(key, keepSrc)
	charge(key, keep, bytes, keep, bytes)
end
`
// The deploy-side confirmation follows retirement of the final old writer.
// Reclaim orphaned source owners and HSCAN the already charged lists first.
const BEGIN_ROLLOUT = LEDGER + `return redis.call('HDEL', totals, 'complete', 'cutting')`
const BEGIN_CUTOVER = LEDGER + `
if not redis.call('HGET', totals, 'cutting') then
	redis.call('HDEL', totals, 'ready', 'complete')
	redis.call('HSET', totals, 'cursor', '0', 'recheckOwners', '0', 'recheck', '0', 'cutting', '1')
end
return 1
`
const ADOPT_PAGE = LEDGER + ADOPT + `
if redis.call('HGET', totals, 'ready') then return 1 end
expireSome()
local recheckOwners = redis.call('HGET', totals, 'recheckOwners')
if recheckOwners then
	local previous = redis.call('HSCAN', owners, recheckOwners, 'COUNT', 16)
	for i = 1, #previous[2], 2 do
		local key = previous[2][i]
		if redis.call('HEXISTS', sizes, key) == 0 then releaseSource(key) end
	end
	if previous[1] == '0' then redis.call('HDEL', totals, 'recheckOwners')
	else redis.call('HSET', totals, 'recheckOwners', previous[1]) end
	return 0
end
local recheck = redis.call('HGET', totals, 'recheck')
if recheck then
	local previous = redis.call('HSCAN', sizes, recheck, 'COUNT', 16)
	for i = 1, #previous[2], 2 do adopt(previous[2][i]) end
	if previous[1] == '0' then redis.call('HDEL', totals, 'recheck')
	else redis.call('HSET', totals, 'recheck', previous[1]) end
	return 0
end
local cursor = redis.call('HGET', totals, 'cursor') or '0'
local page = redis.call('SCAN', cursor, 'MATCH', prefix .. '*', 'COUNT', 32)
for _, key in ipairs(page[2]) do adopt(key) end
redis.call('HSET', totals, 'cursor', page[1])
if page[1] == '0' then
	redis.call('HSET', totals, 'ready', '1')
	if redis.call('HDEL', totals, 'cutting') == 1 then redis.call('HSET', totals, 'complete', '1') end
	return 1
end
return 0
`
const APPEND = LEDGER + ADOPT + `
local key = KEYS[7]
if ARGV[9] == 'session' and redis.call('HGET', KEYS[8], 'id') ~= ARGV[8] then return {-2,0} end
if not redis.call('HGET', totals, 'ready') then return {-1,0} end
local src = ARGV[10]
expireSome()
local deadline = tonumber(redis.call('ZSCORE', expires, key))
if deadline and deadline <= now then releaseExpired(key) end
adopt(key)
local rows, bytes = usage(key)
local added = #ARGV - 10
local delta = 0
for i = 11, #ARGV do delta = delta + #ARGV[i] end
while (rows == 0 and redis.call('ZCARD', expires) >= userCap) or
	(rows == 0 and src ~= '' and tonumber(redis.call('HGET', sources, 's:' .. src) or '0') >= sourceCap) or
	tonumber(redis.call('HGET', totals, 'bytes') or '0') + delta > fleetCap do
	if expireSome() == 0 then break end
end
if rows + added > rowCap or bytes + delta > byteCap or
	(rows == 0 and redis.call('ZCARD', expires) >= userCap) or
	(rows == 0 and src ~= '' and tonumber(redis.call('HGET', sources, 's:' .. src) or '0') >= sourceCap) or
	tonumber(redis.call('HGET', totals, 'bytes') or '0') + delta > fleetCap then return {0,rows} end
if rows == 0 then
	deadline = now + lifetime
	redis.call('ZADD', expires, deadline, key)
	redis.call('ZADD', starts, now, key)
	claimSource(key, src)
else
	deadline = tonumber(redis.call('ZSCORE', expires, key))
end
redis.call('RPUSH', key, unpack(ARGV, 11))
redis.call('PEXPIREAT', key, deadline)
charge(key, rows + added, bytes + delta, added, delta)
return {1,rows + added}
`
const ERASE = LEDGER + `
local n = redis.call('LLEN', KEYS[7])
redis.call('UNLINK', KEYS[7])
forgetUsage(KEYS[7])
return n
`
const STATS = LEDGER + `
if not redis.call('HGET', totals, 'ready') then return false end
local swept = expireSome()
local oldest = redis.call('ZRANGE', starts, 0, 0, 'WITHSCORES')
return {redis.call('HGET', totals, 'rows') or '0', redis.call('HGET', totals, 'bytes') or '0',
	redis.call('ZCARD', expires), oldest[2] and math.max(0, now - tonumber(oldest[2])) or 0, swept, redis.call('HGET', totals, 'complete') or '0'}
`

export function createTraceLog(client, prefix = PREFIX, limits = TRACE_LIMITS) {
	const listPrefix = prefix + 'log:'
	const indexes = ['totals', 'sizes', 'expires', 'starts', 'sources', 'owners'].map(suffix => prefix + 'trace-index:' + suffix)
	const perSourceUsers = limits.perSourceUsers ?? TRACE_LIMITS.perSourceUsers
	const args = [listPrefix, limits.rows, limits.bytes, limits.users, limits.fleetBytes, limits.lifetimeMs, perSourceUsers]
	const run = (script, extraKeys, values = []) =>
		client.eval(script, indexes.length + extraKeys.length, ...indexes, ...extraKeys, ...args, ...values)
	let preparing
	async function prepare() {
		if (!preparing) {
			preparing = (async () => {
				while (!(await run(ADOPT_PAGE, []))) await new Promise(resolve => setTimeout(resolve, 10))
			})().finally(() => { preparing = null })
		}
		return preparing
	}
	return {
		prepare,
		beginRollout: () => run(BEGIN_ROLLOUT, []),
		async reconcileAfterDrain() {
			await run(BEGIN_CUTOVER, [])
			await prepare()
		},
		async append(userId, sessionKey, rows, source = 'unknown') {
			const key = listPrefix + userId
			const raw = rows.map(row => JSON.stringify(row))
			const sourceTag = typeof source === 'string' && source.length > 0 ? source : 'unknown'
			const [status, total] = await run(APPEND, [key, sessionKey || key], [userId, sessionKey ? 'session' : '', sourceTag, ...raw])
			return { status, total }
		},
		erase: userId => run(ERASE, [listPrefix + userId]),
		async stats() {
			let result
			for (let page = 0; page <= Math.ceil(limits.users / 16); page++) {
				result = await run(STATS, [])
				if (!result) return null
				if (result[4] < 16) break
			}
			const [rows, bytes, users, oldestMs] = result.map(Number)
			return { rows, bytes, users, oldestSeconds: oldestMs / 1000, complete: Number(result[5]) === 1 }
		}
	}
}

// Existing callers and pending erasures must also remove pre-upgrade lists.
export function eraseTraceLog(client, userId) {
	return createTraceLog(client).erase(userId)
}
