export const SESSION_CAPACITY = 10000
export const SESSION_PROBATION_TTL_SEC = 5 * 60
export const SESSION_ISSUANCE_PER_MINUTE = 600
// Sized from fleet issuance rate times probation (600/min * 5 min = 3,000) so
// unconfirmed crawler/curl traffic cannot consume the 7,000 confirmed slots.
export const SESSION_UNCONFIRMED_CAPACITY = 3000
export const SESSION_SOURCE_PER_MINUTE = 120
export const SESSION_SOURCE_UNCONFIRMED_CAPACITY = 120
export const SESSION_SOURCE_CAPACITY = 1000

// Session hashes and their capacity reservations are created atomically with a
// short probation TTL until a second request presents the cookie back. Redis
// time gives every replica the same issuance window and expiry clock.
export const CREATE_SESSION = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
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
local probation = tonumber(ARGV[3])
local deadline = now + probation * 1000
redis.call('HSET', KEYS[1], 'id', ARGV[5], 'name', ARGV[6], 'color', ARGV[7], 'org', ARGV[8], 'src', ARGV[9])
redis.call('EXPIRE', KEYS[1], probation)
redis.call('ZADD', KEYS[2], deadline, ARGV[4])
if redis.call('TTL', KEYS[2]) < probation then redis.call('EXPIRE', KEYS[2], probation) end
redis.call('ZADD', KEYS[6], deadline, ARGV[4])
if redis.call('TTL', KEYS[6]) < probation then redis.call('EXPIRE', KEYS[6], probation) end
redis.call('ZADD', KEYS[7], deadline, ARGV[4])
if redis.call('TTL', KEYS[7]) < probation then redis.call('EXPIRE', KEYS[7], probation) end
redis.call('ZADD', KEYS[8], deadline, ARGV[4])
if redis.call('TTL', KEYS[8]) < probation then redis.call('EXPIRE', KEYS[8], probation) end
return result('created', 1)
`

// Confirm an unconfirmed session and extend its sliding expiry to the full
// lifetime. A valid legacy hash can still identify its visitor when the slot
// index is full, keeping its original expiry until there is capacity to adopt.
export const REFRESH_SESSION = `
local values = redis.call('HGETALL', KEYS[1])
if #values == 0 then return values end
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
if not redis.call('ZSCORE', KEYS[2], ARGV[2]) and redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[3]) then return values end
local ttl = tonumber(ARGV[1])
local deadline = now + ttl * 1000
redis.call('EXPIRE', KEYS[1], ttl)
redis.call('ZADD', KEYS[2], deadline, ARGV[2])
if redis.call('TTL', KEYS[2]) < ttl then redis.call('EXPIRE', KEYS[2], ttl) end
redis.call('ZREM', KEYS[3], ARGV[2])
local src = redis.call('HGET', KEYS[1], 'src')
if src and src ~= '' then
	if ARGV[4] and ARGV[4] ~= '' then
		local srcSlots = ARGV[4] .. src
		redis.call('ZREMRANGEBYSCORE', srcSlots, '-inf', now)
		redis.call('ZADD', srcSlots, deadline, ARGV[2])
		if redis.call('TTL', srcSlots) < ttl then redis.call('EXPIRE', srcSlots, ttl) end
	end
	if ARGV[5] and ARGV[5] ~= '' then redis.call('ZREM', ARGV[5] .. src, ARGV[2]) end
end
return values
`

// Atomically mutate a field on an existing session without resurrecting an
// expired hash, confirming probation and extending its sliding expiry.
export const UPDATE_SESSION_FIELD = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
if not redis.call('ZSCORE', KEYS[2], ARGV[4]) and redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[5]) then return 0 end
local ttl = tonumber(ARGV[3])
local deadline = now + ttl * 1000
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[1], ttl)
redis.call('ZADD', KEYS[2], deadline, ARGV[4])
if redis.call('TTL', KEYS[2]) < ttl then redis.call('EXPIRE', KEYS[2], ttl) end
redis.call('ZREM', KEYS[3], ARGV[4])
local src = redis.call('HGET', KEYS[1], 'src')
if src and src ~= '' then
	if ARGV[6] and ARGV[6] ~= '' then
		local srcSlots = ARGV[6] .. src
		redis.call('ZREMRANGEBYSCORE', srcSlots, '-inf', now)
		redis.call('ZADD', srcSlots, deadline, ARGV[4])
		if redis.call('TTL', srcSlots) < ttl then redis.call('EXPIRE', srcSlots, ttl) end
	end
	if ARGV[7] and ARGV[7] ~= '' then redis.call('ZREM', ARGV[7] .. src, ARGV[4]) end
end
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
