/**
 * The scheduled-notification queue behind /demos/notifications.
 *
 * Four keys move together: the entries (id -> JSON), a due-time index (id
 * scored by fireAt), each sender's pending count and each entry's sender
 * (id -> sender). Every operation that adds or removes an entry is one
 * script, so the caps hold however many replicas enqueue at once. Removing
 * an id releases its sender's count through the id -> sender hash, never by
 * decoding the stored entry, so an entry Redis cannot parse as JSON still
 * gives its slot back. The scheduler reads only entries that are due, a
 * bounded number per tick, instead of the whole queue.
 *
 * Entries written without the due index (by a version of the demo that
 * had none, including an older replica during a rolling deploy) are never
 * listed or fired. They are dropped, not delivered: a take that leaves the
 * index empty deletes the other three keys with whatever is left in them.
 *
 * No `$lib` imports: the Redis integration suite runs this module directly.
 */

export const NOTIFICATION_ACTIVITY_KEY = 'demos:notifications:activity'
export const NOTIFICATION_ACTIVITY_CAP = 50

export const NOTIFICATION_QUEUE_LIMITS = Object.freeze({
	/** Pending entries across every sender. */
	entries: 200,
	/**
	 * Pending entries per sender id. It keeps one visitor from filling the
	 * queue, but a client that opens sockets without a session cookie gets a
	 * fresh id on each, so the cap on all entries is what bounds such a client.
	 */
	perSender: 5,
	/**
	 * Serialized bytes per entry. The largest entry the handler builds from
	 * validated input is about 1.9 KB (200 characters of text and two
	 * 40-character names, every one a control character JSON writes as six
	 * bytes), so this refuses only entries the handler would never build.
	 */
	entryBytes: 2048,
	/** Entries the scheduler takes per tick. */
	batch: 25,
	/** Lifetime of the queue keys after the last enqueue. */
	ttlSeconds: 600
})

// Releases the sender's count whether or not the entry is still stored, so
// an entry deleted outside these scripts frees its slot when its id is
// next removed.
const REMOVE = `
local function release(id)
	redis.call('ZREM', KEYS[2], id)
	local sender = redis.call('HGET', KEYS[4], id)
	if sender then
		redis.call('HDEL', KEYS[4], id)
		if redis.call('HINCRBY', KEYS[3], sender, -1) <= 0 then redis.call('HDEL', KEYS[3], sender) end
	end
end
local function remove(id)
	local raw = redis.call('HGET', KEYS[1], id)
	release(id)
	if raw then redis.call('HDEL', KEYS[1], id) end
	return raw
end
`

// KEYS: entries, due, senders, owners. ARGV: id, entry JSON, sender,
// fireAt, entry cap, per-sender cap, key lifetime (s).
export const ENQUEUE = `
if redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[5]) then return 'QUEUE_FULL' end
if tonumber(redis.call('HGET', KEYS[3], ARGV[3]) or '0') >= tonumber(ARGV[6]) then return 'SENDER_FULL' end
if redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2]) == 0 then return 'DUPLICATE' end
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[1])
redis.call('HINCRBY', KEYS[3], ARGV[3], 1)
redis.call('HSET', KEYS[4], ARGV[1], ARGV[3])
for i = 1, 4 do redis.call('EXPIRE', KEYS[i], ARGV[7]) end
return 'OK'
`

// Redis scripts are atomic with respect to other clients, but a runtime
// error does not roll back earlier writes. Check types, sender counts and
// every receipt before touching either the queue or its shared activity list.
export const TAKE_DUE = String.raw`${REMOVE}
local types = {'hash', 'zset', 'hash', 'hash', 'list'}
for i, expected in ipairs(types) do
	local actual = redis.call('TYPE', KEYS[i]).ok
	if actual ~= 'none' and actual ~= expected then return redis.error_reply('Unexpected notification storage type') end
end

-- Older queue rows can contain a lone escaped UTF-16 surrogate. JavaScript
-- accepts those rows; Redis cjson requires a pair. Repair only lone surrogates
-- in the display receipt and return the original JSON for the actual push.
local function decodeEntry(raw)
	local ok, entry = pcall(cjson.decode, raw)
	if ok then return entry end
	local repaired = raw:gsub([=[\(.)]=], function(c)
		if c == [=[\]=] then return [=[\u005c]=] end
		return [=[\]=] .. c
	end)
	repaired = repaired:gsub([=[\u[dD][89aAbB]%x%x\u[dD][c-fC-F]%x%x]=], function(pair)
		return cjson.decode('"' .. pair .. '"')
	end)
	repaired = repaired:gsub([=[\u[dD][89a-fA-F]%x%x]=], [=[\ufffd]=])
	ok, entry = pcall(cjson.decode, repaired)
	if ok then return entry end
end

local ids = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, ARGV[2])
local entries, receipts = {}, {}
for _, id in ipairs(ids) do
	local sender = redis.call('HGET', KEYS[4], id)
	if sender then
		local count = redis.call('HGET', KEYS[3], sender)
		if count and (#count > 15 or not count:match('^[1-9]%d*$')) then
			return redis.error_reply('Invalid notification sender count')
		end
	end
	if redis.call('HSTRLEN', KEYS[1], id) <= tonumber(ARGV[5]) then
		local raw = redis.call('HGET', KEYS[1], id)
		local row = raw and decodeEntry(raw)
		-- cjson can decode non-finite numbers that JSON.parse refuses; its
		-- encoder rejects them anywhere in the row, before we issue a receipt.
		if type(row) == 'table' and row.id == id and pcall(cjson.encode, row)
			and type(row.fromUserName) == 'string'
			and type(row.toUserId) == 'string' and type(row.toUserName) == 'string' and type(row.text) == 'string' then
			local receipt = cjson.encode({id = 'fired:' .. id, ts = tonumber(ARGV[1]), kind = 'fired',
				pushId = id, fromUserName = row.fromUserName, toUserName = row.toUserName, text = row.text, instance = ARGV[3]})
			table.insert(entries, raw)
			table.insert(receipts, receipt)
		end
	end
end

local evicted = {}
if #receipts > 0 then
	redis.call('LPUSH', KEYS[5], unpack(receipts))
	evicted = redis.call('LRANGE', KEYS[5], ARGV[4], -1)
	redis.call('LTRIM', KEYS[5], 0, tonumber(ARGV[4]) - 1)
end
for _, id in ipairs(ids) do
	release(id)
	redis.call('HDEL', KEYS[1], id)
end
if redis.call('ZCARD', KEYS[2]) == 0 then redis.call('UNLINK', KEYS[1], KEYS[3], KEYS[4]) end
return {ids, entries, receipts, evicted}
`

// ARGV: id.
export const CANCEL = `${REMOVE}
return remove(ARGV[1]) or false
`

// ARGV: entry cap. Removes every indexed entry, then the keys themselves,
// which also drops anything the index does not reference.
export const PURGE = `${REMOVE}
local out = {}
for _, id in ipairs(redis.call('ZRANGE', KEYS[2], 0, tonumber(ARGV[1]) - 1)) do
	local raw = remove(id)
	if raw then table.insert(out, raw) end
end
redis.call('UNLINK', KEYS[1], KEYS[2], KEYS[3], KEYS[4])
return out
`

// ARGV: entry cap.
export const LIST = `
local ids = redis.call('ZRANGE', KEYS[2], 0, tonumber(ARGV[1]) - 1)
if #ids == 0 then return {} end
return redis.call('HMGET', KEYS[1], unpack(ids))
`

// Sample the shared queue on a metrics scrape. HSTRLEN returns each indexed
// payload's byte length without bringing the payload into Lua or the worker.
// Even an older oversized hash costs at most one lookup per admitted slot.
const STATS = `
local indexed = redis.call('ZRANGE', KEYS[2], 0, tonumber(ARGV[1]) - 1, 'WITHSCORES')
local bytes = 0
for i = 1, #indexed, 2 do
	bytes = bytes + redis.call('HSTRLEN', KEYS[1], indexed[i])
end
return {#indexed / 2, bytes, indexed[2] or ''}
`

function parseAll(raws) {
	const out = []
	for (const raw of raws ?? []) {
		if (typeof raw !== 'string') continue
		// An entry JSON.parse refuses is skipped; the scripts remove entries
		// by id, so it still leaves the queue when it falls due.
		try { out.push(JSON.parse(raw)) } catch { /* skipped */ }
	}
	return out
}

/**
 * @param {import('ioredis').Redis} client
 * @param {string} [prefix]
 */
export function createNotificationQueue(client, prefix = 'demos:notifications:scheduled', limits = NOTIFICATION_QUEUE_LIMITS, activityKey = NOTIFICATION_ACTIVITY_KEY) {
	const keys = [prefix, `${prefix}:due`, `${prefix}:senders`, `${prefix}:owners`]
	const run = (script, ...args) => client.eval(script, keys.length, ...keys, ...args)
	return {
		/**
		 * Resolves 'OK', 'QUEUE_FULL', 'SENDER_FULL', 'DUPLICATE' or
		 * 'ENTRY_TOO_LARGE'. The entry needs `id`, `fromUserId` and `fireAt`.
		 */
		async enqueue(entry) {
			const raw = JSON.stringify(entry)
			if (Buffer.byteLength(raw) > limits.entryBytes) return 'ENTRY_TOO_LARGE'
			return run(ENQUEUE, entry.id, raw, entry.fromUserId, entry.fireAt, limits.entries, limits.perSender, limits.ttlSeconds)
		},
		/** Claim a bounded batch and record its fired receipts in the same Redis script. */
		async takeDue(now = Date.now(), limit = limits.batch, instance = 'local') {
			const batch = Math.max(0, Math.min(limits.batch, Math.trunc(limit)))
			const [removed, entries, receipts, evicted] = /** @type {string[][]} */ (await client.eval(
				TAKE_DUE, 5, ...keys, activityKey, now, batch, instance, NOTIFICATION_ACTIVITY_CAP, limits.entryBytes
			))
			return { removed, entries: parseAll(entries), receipts: parseAll(receipts), evicted: parseAll(evicted) }
		},
		/** Pending slots, serialized payload bytes and time past the earliest deadline. */
		async stats(now = Date.now()) {
			const [pending, bytes, earliest] = /** @type {[number, number, string]} */ (await run(STATS, limits.entries))
			const overdueMs = earliest === '' ? 0 : Math.max(0, now - Number(earliest))
			return { pending, bytes, oldestOverdueSeconds: overdueMs / 1000 }
		},
		/** Remove one entry; resolves it, or null when it was not queued. */
		async cancel(id) {
			const [entry] = parseAll([await run(CANCEL, id)])
			return entry ?? null
		},
		/** Remove every entry; resolves the removed entries. */
		async purge() {
			return parseAll(await run(PURGE, limits.entries))
		},
		/** Pending entries, soonest first. */
		async list() {
			return parseAll(await run(LIST, limits.entries))
		}
	}
}
