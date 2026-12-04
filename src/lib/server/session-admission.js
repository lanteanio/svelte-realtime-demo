export const SESSION_CAPACITY = 10000
export const SESSION_PROBATION_TTL_SEC = 5 * 60
export const SESSION_MAX_TTL_SEC = 30 * 24 * 60 * 60
export const SESSION_ISSUANCE_PER_MINUTE = 600
// Sized from fleet issuance rate times probation (600/min * 5 min = 3,000) so
// unconfirmed crawler/curl traffic cannot consume the 7,000 confirmed slots.
export const SESSION_UNCONFIRMED_CAPACITY = 3000
export const SESSION_SOURCE_PER_MINUTE = 120
export const SESSION_SOURCE_UNCONFIRMED_CAPACITY = 120
export const SESSION_SOURCE_CAPACITY = 1000

const HOUR_SEC = 60 * 60
const DAY_SEC = 24 * HOUR_SEC
const CONFIRMED_MIN_AGE_MS = 30 * 60 * 1000
const DAY_STAGE_MIN_AGE_MS = 12 * HOUR_SEC * 1000
const SESSION_TIME_AND_SLOT = `
local function nowMs()
	local time = redis.call('TIME')
	return tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
end
local function reserve(key, deadline, id)
	redis.call('ZADD', key, deadline, id)
	if redis.call('PEXPIRETIME', key) < deadline then redis.call('PEXPIREAT', key, deadline) end
end
`

// Session hashes and their capacity reservations are created atomically with a
// short probation TTL until a second request presents the cookie back. Redis
// time gives every replica the same issuance window and expiry clock.
export const CREATE_SESSION = `
${SESSION_TIME_AND_SLOT}
local now = nowMs()
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[6], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[7], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[8], '-inf', now)
local function result(reason, value)
	redis.call('HINCRBY', KEYS[5], reason, 1)
	return value
end
if redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[1]) then return result('capacity', 0) end
if redis.call('ZCARD', KEYS[6]) >= tonumber(ARGV[11]) then return result('unconfirmed', -3) end
local window = math.floor(now / 60000)
local previous = tonumber(redis.call('HGET', KEYS[3], 'window') or '-1')
local count = tonumber(redis.call('HGET', KEYS[3], 'count') or '0')
if previous == window and count >= tonumber(ARGV[2]) then return result('minute', -1) end
local sourceWindow = tonumber(redis.call('HGET', KEYS[4], 'window') or '-1')
local used = 0
if sourceWindow == window then used = tonumber(redis.call('HGET', KEYS[4], ARGV[9]) or '0') end
if used >= tonumber(ARGV[10]) then return result('source', -2) end
if redis.call('ZCARD', KEYS[8]) >= tonumber(ARGV[12]) then return result('source_capacity', -4) end
if redis.call('ZCARD', KEYS[7]) >= tonumber(ARGV[13]) then return result('source_capacity', -4) end
-- Only allocate per-source fields and keys once every admission gate succeeds.
if sourceWindow ~= window then
	redis.call('UNLINK', KEYS[4])
	redis.call('HSET', KEYS[4], 'window', window)
end
redis.call('HINCRBY', KEYS[4], ARGV[9], 1)
redis.call('EXPIRE', KEYS[4], 120)
if previous ~= window then count = 0 end
redis.call('HSET', KEYS[3], 'window', window, 'count', count + 1)
redis.call('EXPIRE', KEYS[3], 120)
local deadline = now + tonumber(ARGV[3]) * 1000
redis.call('HSET', KEYS[1], 'id', ARGV[5], 'name', ARGV[6], 'color', ARGV[7], 'org', ARGV[8], 'src', ARGV[9], 'expiry_stage', '0')
redis.call('PEXPIREAT', KEYS[1], deadline)
reserve(KEYS[2], deadline, ARGV[4])
reserve(KEYS[6], deadline, ARGV[4])
reserve(KEYS[7], deadline, ARGV[4])
reserve(KEYS[8], deadline, ARGV[4])
return result('created', 1)
`

// Both cookie reads and profile writes advance the same state machine.
// The stage start changes only on a promotion, never on a sliding refresh.
const SESSION_RENEWAL = `
${SESSION_TIME_AND_SLOT}
local function renew(id, capacity, sourcePrefix, sourceUnconfirmed, sourceCapacity)
	local now = nowMs()
	redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
	redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
	if not redis.call('ZSCORE', KEYS[2], id) and redis.call('ZCARD', KEYS[2]) >= capacity then return false end
	local state = redis.call('HMGET', KEYS[1], 'expiry_stage', 'expiry_since', 'src')
	local src = state[3]
	local srcSlots = false
	if src and src ~= '' then
		srcSlots = sourcePrefix .. src
		redis.call('ZREMRANGEBYSCORE', srcSlots, '-inf', now)
		if not redis.call('ZSCORE', srcSlots, id) and redis.call('ZCARD', srcSlots) >= sourceCapacity then return false end
	end
	local stage = state[1]
	local since = tonumber(state[2])
	if not stage then
		-- Before staged expiry, an unconfirmed reservation distinguished
		-- a probationary hash from an existing long-lived session.
		stage = redis.call('ZSCORE', KEYS[3], id) and '0' or '3'
	end
	if not since or since <= 0 or since > now then since = now end
	if stage == '0' then
		stage = '1'
		since = now
	elseif stage == '1' and now - since >= ${CONFIRMED_MIN_AGE_MS} then
		stage = '2'
		since = now
	elseif stage == '2' and now - since >= ${DAY_STAGE_MIN_AGE_MS} then
		stage = '3'
		since = now
	elseif stage ~= '1' and stage ~= '2' and stage ~= '3' then
		stage = '1'
		since = now
	end
	if state[1] ~= stage or tonumber(state[2]) ~= since then
		redis.call('HSET', KEYS[1], 'expiry_stage', stage, 'expiry_since', since)
	end
	local ttl = stage == '3' and ${SESSION_MAX_TTL_SEC} or (stage == '2' and ${DAY_SEC} or ${HOUR_SEC})
	local deadline = now + ttl * 1000
	redis.call('PEXPIREAT', KEYS[1], deadline)
	reserve(KEYS[2], deadline, id)
	redis.call('ZREM', KEYS[3], id)
	if srcSlots then
		reserve(srcSlots, deadline, id)
		redis.call('ZREM', sourceUnconfirmed .. src, id)
	end
	return true
end
`

// A legacy session can still identify its visitor at capacity. Its existing
// expiry is left alone until there is room to adopt its reservation.
export const REFRESH_SESSION = `
${SESSION_RENEWAL}
local values = redis.call('HGETALL', KEYS[1])
if #values == 0 then return values end
renew(ARGV[1], tonumber(ARGV[2]), ARGV[3], ARGV[4], tonumber(ARGV[5]))
return values
`

// Atomically mutate a field on an existing session without resurrecting an
// expired hash or skipping the ordinary cookie renewal rules.
export const UPDATE_SESSION_FIELD = `
${SESSION_RENEWAL}
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
if not renew(ARGV[3], tonumber(ARGV[4]), ARGV[5], ARGV[6], tonumber(ARGV[7])) then return 0 end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
return 1
`

// Delete a session and release its fleet and per-source capacity reservations,
// only when it holds the identity the caller names. 1 deleted, 0 already gone,
// -1 another identity's session (left untouched).
export const REVOKE_SESSION = `
local id = redis.call('HGET', KEYS[1], 'id')
if id and id ~= ARGV[1] then return -1 end
local src = redis.call('HGET', KEYS[1], 'src')
local removed = redis.call('DEL', KEYS[1])
redis.call('ZREM', KEYS[2], ARGV[2])
redis.call('ZREM', KEYS[3], ARGV[2])
if src and src ~= '' then
	if ARGV[3] and ARGV[3] ~= '' then redis.call('ZREM', ARGV[3] .. src, ARGV[2]) end
	if ARGV[4] and ARGV[4] ~= '' then redis.call('ZREM', ARGV[4] .. src, ARGV[2]) end
end
return removed
`
