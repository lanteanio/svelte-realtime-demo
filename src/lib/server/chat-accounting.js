// All operations that admit, charge or release storage execute in one Redis script.
// The persistent charge list mirrors the expiring wire list. It keeps the
// allocation token, byte count, fingerprint and optional keyed network digest.
export const CHAT_ACCOUNTING = `
local original = 'demos:chat:rooms'
local legacy = 'demos:chat:reconcile-pending'
local scan = 'demos:chat:reconcile'
local anchors = 'demos:chat:anchors'
local leases = 'demos:chat:leases'
local creators = 'demos:chat:creators'
local ownerRooms = 'demos:chat:owner-rooms'
local ownerBytes = 'demos:chat:owner-bytes'
local sourceRooms = 'demos:chat:source-rooms'
local sourceBytes = 'demos:chat:source-bytes'
local roomSources = 'demos:chat:room-sources'
local oldRoomSources = 'demos:chat:room-sources-recount'
local sourceRecount = 'demos:chat:source-recount'
local identities = 'demos:chat:identities'
local reverse = 'demos:chat:identity-reverse'
local totals = 'demos:chat:totals'
local dirty = 'demos:chat:dirty'
local payloadExpiry = 'demos:chat:payload-expiry'
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local idle = tonumber(ARGV[1])
local fleetRooms, identityRooms = tonumber(ARGV[2]), tonumber(ARGV[3])
local fleetBytes, identityBytes = tonumber(ARGV[4]), tonumber(ARGV[5])
local keep, roomBatch, rowBatch = tonumber(ARGV[6]), tonumber(ARGV[7]), tonumber(ARGV[8])
local roomsPerSource, bytesPerSource = tonumber(ARGV[9]), tonumber(ARGV[10])
local room, owner = ARGV[11], ARGV[12]
local offered = {general=true, random=true, private=true}

local function data(id) return 'demos:chat:room:' .. id end
local function charges(id) return 'demos:chat:charges:' .. id end
local function validRoom(id)
  return type(id) == 'string' and #id > 0 and #id <= 64 and string.match(id, '^[A-Za-z0-9_%-]+$') ~= nil
end
local function count(key, field) return tonumber(redis.call('HGET', key, field) or 0) end
-- No room or durable message ledger contains a visitor identifier. Dropping
-- this single association detaches all their reservations, including ones
-- which other subscribed visitors continue to renew after erasure.
local function lookup(id) return redis.call('HGET', identities, redis.sha1hex(id)) end
local function token(id)
  local digest = redis.sha1hex(id)
  local found = redis.call('HGET', identities, digest)
  if found then return found end
  local value = tostring(redis.call('HINCRBY', totals, 'identity-sequence', 1))
  redis.call('HSET', identities, digest, value)
  redis.call('HSET', reverse, value, digest)
  return value
end
local function adjustment(key, field, delta)
  if delta == 0 then return end
  if redis.call('HINCRBY', key, field, delta) == 0 then redis.call('HDEL', key, field) end
end
local function forgetUnusedToken(id)
  if redis.call('HEXISTS', ownerBytes, id) == 1 or redis.call('HEXISTS', ownerRooms, id) == 1 then return end
  local digest = redis.call('HGET', reverse, id)
  if digest then
    redis.call('HDEL', identities, digest)
    redis.call('HDEL', reverse, id)
  end
end
local function adjustBytes(sender, delta)
  adjustment(ownerBytes, sender, delta)
  adjustment(totals, 'bytes', delta)
end
local function adjustSourceBytes(id, source, delta)
  if source and redis.call('SISMEMBER', sourceRecount, id) == 0 then adjustment(sourceBytes, source, delta) end
end
local function appendCharge(id, sender, bytes, fingerprint, source)
  redis.call('RPUSH', charges(id), cjson.encode({sender, bytes, fingerprint, source}))
  adjustBytes(sender, bytes)
  adjustSourceBytes(id, source, bytes)
end
local function refund(id, record)
  if record then
    local entry = cjson.decode(record)
    adjustBytes(entry[1], -entry[2])
    adjustSourceBytes(id, entry[4], -entry[2])
    forgetUnusedToken(entry[1])
  end
end
local function resetCharges(id)
  -- A current writer keeps at most 100 records in the ledger.
  for _, record in ipairs(redis.call('LRANGE', charges(id), 0, 99)) do refund(id, record) end
  redis.call('DEL', charges(id))
end
local function clearExpiredPayload(id)
  resetCharges(id)
  redis.call('ZREM', dirty, id)
  redis.call('ZREM', payloadExpiry, id)
  redis.call('HDEL', anchors, id)
end
local function markDirty(id)
  if not redis.call('ZSCORE', dirty, id) then
    redis.call('ZADD', dirty, redis.call('HINCRBY', totals, 'sequence', 1), id)
  end
end
local function releaseSourceRoom(id)
  local binding = redis.call('HGET', roomSources, id)
  if binding then
    adjustment(sourceRooms, string.sub(binding, 1, 64), -1)
    redis.call('HDEL', roomSources, id)
  end
end
local function track(id, sender, timestamp, source)
  if not offered[id] and redis.call('HSETNX', creators, id, sender) == 1 then
    adjustment(ownerRooms, sender, 1)
    releaseSourceRoom(id)
    if source then
      redis.call('HSET', roomSources, id, source .. ':' .. sender)
      adjustment(sourceRooms, source, 1)
    end
  end
  redis.call('ZADD', leases, timestamp, id)
  -- The old writer consults this index too. Sharing its custom-room slots
  -- prevents two separately full admission pools during a rolling update.
  if not offered[id] then
    redis.call('ZADD', original, timestamp, id)
    redis.call('PERSIST', original)
  end
end
local function release(id)
  resetCharges(id)
  releaseSourceRoom(id)
  local creator = redis.call('HGET', creators, id)
  if creator then
    adjustment(ownerRooms, creator, -1)
    forgetUnusedToken(creator)
    redis.call('HDEL', creators, id)
  end
  redis.call('ZREM', leases, id)
  redis.call('ZREM', original, id)
  redis.call('ZREM', dirty, id)
  redis.call('ZREM', payloadExpiry, id)
  redis.call('HDEL', anchors, id)
  redis.call('UNLINK', data(id))
end
local function dropInvalid(id)
  release(id)
  redis.call('ZREM', legacy, id)
end
local function reject(reason)
  redis.call('HINCRBY', totals, 'reject:' .. reason, 1)
  return {0, {}, reason}
end

-- Previous writers kept the same wire list and a bounded last-touch index.
-- Consume one indexed room per operation, including writes from a rolling
-- deployment. New admissions wait for unmeasured legacy history to be charged.
local function adopt(id, timestamp)
  if not validRoom(id) then
    -- Older public writers could leave unreachable invalid list names. Drop
    -- them directly so they are never returned as topics.
    dropInvalid(id)
    return true
  end
  local newCustom = not offered[id] and not redis.call('ZSCORE', leases, id)
  if newCustom and redis.call('HLEN', creators) >= fleetRooms and redis.call('LLEN', data(id)) == 0 then
    redis.call('ZREM', legacy, id)
    redis.call('ZREM', original, id)
    return true
  end
  if (newCustom and redis.call('HLEN', creators) >= fleetRooms) or redis.call('LLEN', data(id)) > 100 then
    markDirty(id)
    return false
  end
  local records = redis.call('LRANGE', data(id), 0, 99)
  -- Keep the opaque allocation on surviving wire rows. Re-decoding the
  -- erased author's old wire message would otherwise recreate the lookup
  -- when a rolling writer changes an unrelated row of this shared room.
  local priorCharges, priorSenders = {}, {}
  for _, encoded in ipairs(redis.call('LRANGE', charges(id), 0, 99)) do
    local entry = cjson.decode(encoded)
    if entry[3] then
      local bucket = priorCharges[entry[3]] or {next=1}
      bucket[#bucket + 1] = entry
      priorCharges[entry[3]] = bucket
    end
    adjustBytes(entry[1], -entry[2])
    adjustSourceBytes(id, entry[4], -entry[2])
    priorSenders[entry[1]] = true
  end
  redis.call('DEL', charges(id))
  for _, raw in ipairs(records) do
    local fingerprint = redis.sha1hex(raw)
    local bucket = priorCharges[fingerprint]
    local prior = bucket and bucket[bucket.next]
    if prior then bucket.next = bucket.next + 1 end
    -- Unindexed wire history can predate a completed erasure. Never
    -- reconstruct a visitor association from the contents of an old row.
    appendCharge(id, prior and prior[1] or '<legacy>', #raw, fingerprint, prior and prior[4])
  end
  for id, _ in pairs(priorSenders) do forgetUnusedToken(id) end
  local prior = tonumber(redis.call('ZSCORE', leases, id) or 0)
  local remaining = redis.call('PTTL', data(id))
  local storedAt = remaining >= 0 and now - idle * 1000 + remaining or 0
  track(id, '<legacy>', math.max(prior, math.min(now, math.max(timestamp, storedAt))))
  if #records > 0 then
    redis.call('HSET', anchors, id, redis.sha1hex(records[#records]))
    markDirty(id)
    local ttl = redis.call('PTTL', data(id))
    if ttl == -1 then
      ttl = idle * 1000
      redis.call('PEXPIRE', data(id), ttl)
    end
    redis.call('ZADD', payloadExpiry, now + ttl, id)
  else
    redis.call('HDEL', anchors, id)
    redis.call('ZREM', dirty, id)
    redis.call('ZREM', payloadExpiry, id)
  end
  if offered[id] then redis.call('ZREM', original, id) end
  redis.call('ZREM', legacy, id)
  return true
end
local function roomCount()
  local result = redis.call('ZCARD', original)
  for id, _ in pairs(offered) do if redis.call('ZSCORE', original, id) then result = result - 1 end end
  return result
end
local function discoverRoom(id, originalScore)
  if not validRoom(id) then
    dropInvalid(id)
    return
  end
  local known = redis.call('ZSCORE', leases, id)
  local n = redis.call('LLEN', data(id))
  -- A tracked room whose wire list expired natively has no data key left while
  -- its charge list and anchor remain until reaped. Refund it in place instead
  -- of marking it legacy and closing chat for a full keyspace rescan.
  if known and not redis.call('ZSCORE', legacy, id) and n == 0
      and (not originalScore or tonumber(originalScore) == tonumber(known))
      and redis.call('PTTL', data(id)) == -2 then
    if redis.call('EXISTS', charges(id)) == 1 or redis.call('HEXISTS', anchors, id) == 1 then
      clearExpiredPayload(id)
    end
    if tonumber(known) <= now - idle * 1000 then release(id) end
    return
  end
  local latest = n > 0 and redis.sha1hex(redis.call('LINDEX', data(id), -1)) or false
  if not known or (originalScore and tonumber(originalScore) ~= tonumber(known))
      or redis.call('LLEN', charges(id)) ~= n or redis.call('HGET', anchors, id) ~= latest then
    redis.call('ZADD', legacy, originalScore or now, id)
    redis.call('HSET', scan, 'dirty', 1, 'ready', 0)
  end
end
-- Scan an opaque Redis cursor one page at a time. Drain the page's pending
-- ids before scanning the next; the migration queue cannot accumulate the
-- keyspace. A second full pass without repairs establishes completeness.
local function discover()
  if redis.call('ZCARD', legacy) > 0 then return end
  local phase = redis.call('HGET', scan, 'phase') or 'rooms'
  local cursor = redis.call('HGET', scan, 'cursor') or '0'
  local page
  if phase == 'rooms' then
    page = redis.call('ZSCAN', original, cursor, 'COUNT', 16)
    for i = 1, #page[2], 2 do discoverRoom(page[2][i], page[2][i + 1]) end
  else
    local prefix = 'demos:chat:room:'
    page = redis.call('SCAN', cursor, 'MATCH', prefix .. '*', 'COUNT', 32)
    for _, key in ipairs(page[2]) do
      local id = string.sub(key, #prefix + 1)
      if redis.call('TYPE', key).ok == 'list' then discoverRoom(id, redis.call('ZSCORE', original, id)) end
    end
  end
  if page[1] == '0' then
    if phase == 'rooms' then phase = 'data'
    else
      phase = 'rooms'
      if redis.call('HGET', scan, 'dirty') == '1' then redis.call('HDEL', scan, 'dirty')
      elseif redis.call('ZCARD', legacy) == 0 then
        redis.call('HSET', scan, 'ready', 1, 'routine', 0, 'verified', math.floor(now / 1000))
      end
    end
  end
  redis.call('HSET', scan, 'phase', phase, 'cursor', page[1])
end
local function reapLease(id)
  local oldScore = tonumber(redis.call('ZSCORE', original, id) or 0)
  if redis.call('PTTL', data(id)) > 0 or oldScore > now - idle * 1000 then
    adopt(id, oldScore)
  else release(id) end
end
local function reap()
  local expired = redis.call('ZRANGEBYSCORE', leases, '-inf', now - idle * 1000, 'LIMIT', 0, 1)
  if #expired > 0 and not redis.call('ZSCORE', legacy, expired[1]) then reapLease(expired[1]) end
  -- Active subscribers can renew leases independently of a message's TTL.
  -- Refund a naturally expired wire list even when the next writer uses a different room.
  local expiredData = redis.call('ZRANGEBYSCORE', payloadExpiry, '-inf', now, 'LIMIT', 0, 1)
  if #expiredData > 0 then
    local id = expiredData[1]
    local ttl = redis.call('PTTL', data(id))
    if ttl == -2 then
      clearExpiredPayload(id)
    elseif ttl >= 0 then
      redis.call('ZADD', payloadExpiry, now + ttl, id)
    else
      redis.call('EXPIRE', data(id), idle)
      redis.call('ZADD', payloadExpiry, now + idle * 1000, id)
    end
  end
end
local function maintenance()
  local pending = redis.call('ZRANGE', legacy, 0, 0, 'WITHSCORES')
  if #pending > 0 then adopt(pending[1], tonumber(pending[2])) end
  reap()
end

local function recountSourceRoom(id)
  local binding = redis.call('HGET', oldRoomSources, id)
  if binding and redis.call('HGET', creators, id) == string.sub(binding, 66) then
    redis.call('HSET', roomSources, id, binding)
    adjustment(sourceRooms, string.sub(binding, 1, 64), 1)
  end
  redis.call('HDEL', oldRoomSources, id)
  for _, encoded in ipairs(redis.call('LRANGE', charges(id), 0, 99)) do
    local ok, entry = pcall(cjson.decode, encoded)
    if ok and type(entry) == 'table' and type(entry[4]) == 'string' and #entry[4] == 64
        and string.match(entry[4], '^[a-f0-9]+$') and type(entry[2]) == 'number' and entry[2] > 0
        and entry[2] <= fleetBytes and entry[2] % 1 == 0 then
      adjustment(sourceBytes, entry[4], entry[2])
    end
  end
end
`

export const CHAT_RECONCILE = CHAT_ACCOUNTING + `
if room == 'restart' then
  -- The previous release ignores source stamps when it refunds a row or
  -- releases a room, including rooms counted before an interrupted pass.
  -- Preserve both sides of that pass, then regroup from current leases.
  local tracked = redis.call('ZRANGE', leases, 0, -1)
  for _, id in ipairs(tracked) do
    local binding = redis.call('HGET', roomSources, id)
    if binding then redis.call('HSET', oldRoomSources, id, binding) end
  end
  redis.call('UNLINK', sourceRooms, sourceBytes, roomSources, sourceRecount)
  if #tracked > 0 then redis.call('SADD', sourceRecount, unpack(tracked))
  else redis.call('UNLINK', oldRoomSources) end
end
if room == 'restart' or count(scan, 'ready') == 1 then
  redis.call('HSET', scan, 'ready', 0, 'cursor', 0, 'phase', 'rooms')
end
return 1
`

export const CHAT_WARM = CHAT_ACCOUNTING + `
if count(scan, 'ready') == 1 then
  if room == 'heartbeat' and count(scan, 'routine') == 0 and now - count(scan, 'verified') * 1000 >= 30000 then
    redis.call('HSET', scan, 'phase', 'rooms', 'cursor', 0, 'routine', 1)
  elseif room ~= 'heartbeat' and now < count(scan, 'next-page') then return 1 end
end
redis.call('HSET', scan, 'next-page', now + 250)
reap()
if redis.call('EXISTS', sourceRecount) == 1 then
  for _, id in ipairs(redis.call('SPOP', sourceRecount, roomBatch)) do recountSourceRoom(id) end
  if redis.call('EXISTS', sourceRecount) == 0 then redis.call('UNLINK', oldRoomSources) end
  return 0
end
discover()
local pending = redis.call('ZRANGE', legacy, 0, 0, 'WITHSCORES')
if #pending > 0 and not adopt(pending[1], tonumber(pending[2])) then return -1 end
if room == 'heartbeat' and count(scan, 'routine') == 1 then return 0 end
return count(scan, 'ready')
`

export const CHAT_WRITE = CHAT_ACCOUNTING + `
if not validRoom(room) then return {0, {}} end
if KEYS[1] and redis.call('HGET', KEYS[1], 'id') ~= owner then return {-1, {}} end
maintenance()
if redis.call('ZSCORE', original, room) or redis.call('EXISTS', data(room)) == 1 then
  discoverRoom(room, redis.call('ZSCORE', original, room))
end
local active = tonumber(redis.call('ZSCORE', leases, room) or 0) > now - idle * 1000
-- A requested lease may be expired even when another expired lease was reaped.
if not active and redis.call('ZSCORE', leases, room) and not redis.call('ZSCORE', legacy, room) then reapLease(room) end
local old = redis.call('ZSCORE', legacy, room)
if old then adopt(room, tonumber(old)) end
if not old and not redis.call('ZSCORE', leases, room) and redis.call('EXISTS', data(room)) == 1 then
  -- A pre-index room may still have its old native TTL.
  redis.call('ZADD', legacy, now, room)
  adopt(room, now)
end
active = redis.call('ZSCORE', leases, room)
local raw = ARGV[13]
if raw == '' then raw = nil end
local source = ARGV[14]
if source == '' then source = nil end
if (raw or (not active and not offered[room])) and
    (redis.call('ZCARD', legacy) > 0 or count(scan, 'ready') == 0 or redis.call('EXISTS', sourceRecount) == 1) then
  return reject('legacy_pending')
end
if not active and not offered[room] then
  if redis.call('HLEN', creators) >= fleetRooms or (not redis.call('ZSCORE', original, room) and roomCount() >= fleetRooms) then return reject('fleet_rooms') end
  local current = lookup(owner)
  if current and count(ownerRooms, current) >= identityRooms then return reject('owner_rooms') end
  if source and count(sourceRooms, source) >= roomsPerSource then return reject('source_rooms') end
end
if not raw then
  if active or offered[room] then
    local binding = redis.call('HGET', roomSources, room)
    if not binding or string.sub(binding, 1, 64) == source then track(room, '<legacy>', now) end
  else track(room, token(owner), now, source) end
  return {1, {}}
end

local n = redis.call('LLEN', data(room))
if n == 0 and (redis.call('EXISTS', charges(room)) == 1 or redis.call('HEXISTS', anchors, room) == 1) then
  clearExpiredPayload(room)
end
local current = lookup(owner)
local oldBytes, selfBytes, legacyCredit, sourceCredit = 0, 0, 0, 0
if n >= keep then
  local charge = redis.call('LINDEX', charges(room), 0)
  if charge then
    local entry = cjson.decode(charge)
    oldBytes = entry[2]
    if entry[1] == current then selfBytes = oldBytes end
    if entry[1] == '<legacy>' then legacyCredit = oldBytes end
    if source and entry[4] == source then sourceCredit = oldBytes end
  end
end
local before = count(totals, 'bytes')
if before + #raw - oldBytes > math.max(before, fleetBytes) then return reject('fleet_bytes') end
local known = current and count(ownerBytes, current) or 0
local unknown = count(ownerBytes, '<legacy>')
local nextKnown = known + #raw - selfBytes
-- Until unknown rows are purged, any one sender might own them all. An
-- over-limit historic balance may shrink through replacement without
-- allowing the sender's known allowance or the worst-case balance to grow.
if nextKnown > identityBytes or nextKnown + unknown - legacyCredit > math.max(identityBytes, known + unknown) then
  return reject('owner_bytes')
end
if source and count(sourceBytes, source) + #raw - sourceCredit > bytesPerSource then return reject('source_bytes') end
local evicted = {}
if n >= keep then
  evicted[1] = redis.call('LPOP', data(room))
  refund(room, redis.call('LPOP', charges(room)))
end
local sender = token(owner)
track(room, sender, now, source)
redis.call('RPUSH', data(room), raw)
local fingerprint = redis.sha1hex(raw)
redis.call('HSET', anchors, room, fingerprint)
appendCharge(room, sender, #raw, fingerprint, source)
redis.call('EXPIRE', data(room), idle)
redis.call('ZADD', payloadExpiry, now + idle * 1000, room)
markDirty(room)
return {1, evicted}
`

export const CHAT_EMPTY = CHAT_ACCOUNTING + `
if not validRoom(room) then
  dropInvalid(room)
  return {}
end
local result = {}
if redis.call('ZSCORE', original, room) or redis.call('EXISTS', data(room)) == 1 then
  discoverRoom(room, redis.call('ZSCORE', original, room))
end
if redis.call('ZSCORE', legacy, room) and (not offered[room] and not redis.call('ZSCORE', leases, room) and redis.call('HLEN', creators) >= fleetRooms) then
  -- Surplus older rooms keep no new lease. Publish their rows in
  -- bounded slices while retaining existing valid rooms and reservations.
  for i = 1, rowBatch do
    local raw = redis.call('LPOP', data(room))
    if not raw then break end
    result[i] = raw
  end
  if redis.call('LLEN', data(room)) == 0 then
    release(room)
    redis.call('ZREM', legacy, room)
  end
  return result
end
local excess = math.max(0, redis.call('LLEN', data(room)) - 100)
if excess > 0 then
  -- Older over-cap lists drain in small slices before their newest 100 are adopted.
  for i = 1, math.min(excess, rowBatch) do result[i] = redis.call('LPOP', data(room)) end
  markDirty(room)
  return result
end
local old = redis.call('ZSCORE', legacy, room)
if old then adopt(room, tonumber(old)) end
for i = 1, rowBatch do
  local raw = redis.call('LPOP', data(room))
  if not raw then break end
  refund(room, redis.call('LPOP', charges(room)))
  result[i] = raw
end
if redis.call('LLEN', data(room)) == 0 then
  resetCharges(room)
  redis.call('ZREM', dirty, room)
  redis.call('ZREM', payloadExpiry, room)
  redis.call('HDEL', anchors, room)
end
return result
`

export const CHAT_PURGE_ROOMS = CHAT_ACCOUNTING + `
maintenance()
local valid = {}
local seen = {}
local scanned = 0
local limit = math.max(roomBatch * 16, 64)
while #valid < roomBatch and scanned < limit do
  local batch = redis.call('ZRANGE', dirty, 0, roomBatch - 1)
  if #batch == 0 then break end
  local dropped = false
  for _, id in ipairs(batch) do
    if seen[id] then return valid end
    scanned = scanned + 1
    if not validRoom(id) then
      dropInvalid(id)
      dropped = true
    else
      seen[id] = true
      redis.call('ZADD', dirty, redis.call('HINCRBY', totals, 'sequence', 1), id)
      valid[#valid + 1] = id
      if #valid >= roomBatch then break end
    end
  end
  if not dropped then break end
end
return valid
`

export const CHAT_TRACKED = CHAT_ACCOUNTING + `
maintenance()
local raw = redis.call('ZREVRANGE', leases, 0, fleetRooms + 2)
local rooms = {}
for _, id in ipairs(raw) do
  if not validRoom(id) then
    dropInvalid(id)
  else
    rooms[#rooms + 1] = id
  end
end
if room ~= 'sources' then return rooms end
local result = {}
for i, id in ipairs(rooms) do
  local binding = redis.call('HGET', roomSources, id)
  result[i] = {id, binding and string.sub(binding, 1, 64) or ''}
end
return result
`

export const CHAT_RENEW = CHAT_ACCOUNTING + `
for i = 11, #ARGV, 2 do
  local id = ARGV[i]
  local last = redis.call('ZSCORE', leases, id)
  local binding = redis.call('HGET', roomSources, id)
  local source = binding and string.sub(binding, 1, 64) or ''
  if last and tonumber(last) > now - idle * 1000 and source == ARGV[i + 1] then track(id, '<legacy>', now) end
end
return 1
`

export const CHAT_STATS = CHAT_ACCOUNTING + `
reap()
local liveRooms = redis.call('ZCOUNT', leases, '(' .. (now - idle * 1000), '+inf')
local actual = liveRooms
for id, _ in pairs(offered) do
  if tonumber(redis.call('ZSCORE', leases, id) or 0) > now - idle * 1000 then actual = actual - 1 end
end
return {actual, count(totals, 'bytes'), redis.call('ZCARD', dirty),
  count(totals, 'reject:owner_rooms'), count(totals, 'reject:fleet_rooms'),
  count(totals, 'reject:owner_bytes'), count(totals, 'reject:fleet_bytes'), count(totals, 'reject:legacy_pending'),
  count(scan, 'ready'), count(scan, 'verified'), liveRooms, count(ownerRooms, '<legacy>'), count(ownerBytes, '<legacy>'),
  count(totals, 'reject:source_rooms'), count(totals, 'reject:source_bytes')}
`

export const CHAT_DETACH = CHAT_ACCOUNTING + `
local digest = redis.sha1hex(owner)
local current = redis.call('HGET', identities, digest)
if not current then return 0 end
redis.call('HDEL', identities, digest)
redis.call('HDEL', reverse, current)
return 1
`
