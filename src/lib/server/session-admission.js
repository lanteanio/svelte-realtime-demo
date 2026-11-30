export const SESSION_CAPACITY = 10000
export const SESSION_ISSUANCE_PER_MINUTE = 600
export const SESSION_SOURCE_PER_MINUTE = 120

// Session hashes and their capacity reservations are created atomically.
// Redis time gives every replica the same issuance window and expiry clock.
export const CREATE_SESSION = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
local function result(reason, value)
	redis.call('HINCRBY', KEYS[5], reason, 1)
	return value
end
if redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[1]) then return result('capacity', 0) end
local window = math.floor(now / 60000)
local previous = tonumber(redis.call('HGET', KEYS[3], 'window') or '-1')
local count = tonumber(redis.call('HGET', KEYS[3], 'count') or '0')
if previous == window and count >= tonumber(ARGV[2]) then return result('minute', -1) end
local sourceWindow = tonumber(redis.call('HGET', KEYS[4], 'window') or '-1')
local used = 0
if sourceWindow == window then used = tonumber(redis.call('HGET', KEYS[4], ARGV[9]) or '0') end
if used >= tonumber(ARGV[10]) then return result('source', -2) end
-- This hash only allocates fields for admitted requests. Its field count
-- is bounded by the fleet issuance allowance, independent of refusals.
if sourceWindow ~= window then
	redis.call('UNLINK', KEYS[4])
	redis.call('HSET', KEYS[4], 'window', window)
end
redis.call('HINCRBY', KEYS[4], ARGV[9], 1)
redis.call('EXPIRE', KEYS[4], 120)
if previous ~= window then count = 0 end
redis.call('HSET', KEYS[3], 'window', window, 'count', count + 1)
redis.call('EXPIRE', KEYS[3], 120)
redis.call('HSET', KEYS[1], 'id', ARGV[5], 'name', ARGV[6], 'color', ARGV[7], 'org', ARGV[8])
redis.call('EXPIRE', KEYS[1], ARGV[3])
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[3]) * 1000, ARGV[4])
redis.call('EXPIRE', KEYS[2], ARGV[3])
return result('created', 1)
`

// A valid legacy hash can still identify its visitor when the slot index is
// full. It keeps its original expiry until there is capacity to adopt it.
export const REFRESH_SESSION = `
local values = redis.call('HGETALL', KEYS[1])
if #values == 0 then return values end
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
if not redis.call('ZSCORE', KEYS[2], ARGV[2]) and redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[3]) then return values end
redis.call('EXPIRE', KEYS[1], ARGV[1])
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[1]) * 1000, ARGV[2])
redis.call('EXPIRE', KEYS[2], ARGV[1])
return values
`

// Delete a session and release its capacity reservation, only when it holds
// the identity the caller names. 1 deleted, 0 already gone, -1 another
// identity's session (left untouched).
export const REVOKE_SESSION = `
local id = redis.call('HGET', KEYS[1], 'id')
if id and id ~= ARGV[1] then return -1 end
local removed = redis.call('DEL', KEYS[1])
redis.call('ZREM', KEYS[2], ARGV[2])
return removed
`
