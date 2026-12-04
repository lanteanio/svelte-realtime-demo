/** Cluster-shared pagination log. The original LIST stays readable across upgrades. */
export const PAGINATION_LOG_LIMITS = Object.freeze({
	seeded: 200,
	appended: 200,
	entryBytes: 2048,
	trimBatch: 25
})

const messages = [
	'GET /api/orders 200 12ms', 'POST /api/checkout 201 87ms',
	'cache miss for product-catalog', 'rate-limit applied to ip 10.0.0.42',
	'webhook dispatched: order.created', 'cron tick: cleanup-stale-sessions',
	'redis circuit: closed -> half-open', 'GET /healthz 200 1ms',
	'queue depth 142 (warn threshold 100)', 'background job retry 2/3 for invoice-restamp',
	'feature-flag refresh: 18 entries', 'GET /api/users/me 304 4ms'
]
const levels = ['info', 'info', 'info', 'info', 'warn', 'error']
const sampleLevels = ['info', 'info', 'info', 'warn', 'info', 'info', 'warn', 'info', 'warn', 'warn', 'info', 'info']

export function seedRows(now, count = PAGINATION_LOG_LIMITS.seeded) {
	return Array.from({ length: count }, (_, i) => JSON.stringify({
		id: 'log-' + (i + 1), ts: now - (count - i) * 10_000,
		severity: levels[i % levels.length], message: messages[i % messages.length], seq: i + 1
	}))
}

// A sequence counter can outlive a lost list. Keep the high-water mark so
// newly appended rows never acquire an id still held by a subscriber.
const SEED = `
if redis.call('EXISTS', KEYS[1]) ~= 0 then return end
local previous = tonumber(redis.call('GET', KEYS[2]) or '0')
redis.call('RPUSH', KEYS[1], unpack(ARGV))
redis.call('SET', KEYS[2], math.max(previous, #ARGV))
redis.call('HSET', KEYS[3], 'head', redis.sha1hex(ARGV[1]), 'seed', #ARGV)
redis.call('SET', KEYS[4], '1')
`

// A legacy list may contain only visitor rows when the boot seed failed.
// Validate the full contiguous synthetic prefix once. New writes preserve
// it. A changed head or missing boundary causes a fresh bounded scan.
const INSPECT = `
local size = redis.call('LLEN', KEYS[1])
if size == 0 then return false end
local messages = {${messages.map(s => JSON.stringify(s)).join(',')}}
local levels = {${levels.map(s => JSON.stringify(s)).join(',')}}
local function isSeed(i)
	local raw = redis.call('LINDEX', KEYS[1], i - 1)
	if not raw or #raw > tonumber(ARGV[3]) then return false end
	local ok, row = pcall(cjson.decode, raw)
	return ok and type(row) == 'table' and row.seq == i and row.id == 'log-' .. i
		and row.message == messages[(i - 1) % #messages + 1]
		and row.severity == levels[(i - 1) % #levels + 1]
end
local seed
local target = tonumber(ARGV[1])
local first = redis.call('LINDEX', KEYS[1], 0)
local fingerprint = redis.sha1hex(first)
local cached = redis.call('HMGET', KEYS[3], 'head', 'seed')
if cached[1] == fingerprint and cached[2] then
	local n = tonumber(cached[2])
	if n and n <= size and (n == 0 or isSeed(n)) then seed = n end
end
if not seed then
	seed = 0
	while seed < math.min(target, size) and isSeed(seed + 1) do seed = seed + 1 end
	redis.call('HSET', KEYS[3], 'head', fingerprint, 'seed', seed)
end
-- Older workers reseed destructively when their one-hour boot guard expires.
-- Pin their guard as soon as the existing list has been adopted.
if redis.call('TTL', KEYS[4]) ~= -1 then redis.call('SET', KEYS[4], '1') end
`

// Cursors in the immutable seed retain the original { offset } shape.
// In the mutable suffix an anchor locates the last inspected row after
// another worker evicts entries. If it has gone, resume at the earliest
// surviving visitor row. CRUD merge tolerates a repeated row.
const PAGE = INSPECT + `
local offset, pageSize, anchor = tonumber(ARGV[4]), tonumber(ARGV[5]), ARGV[6]
local suffix = math.max(seed, size - tonumber(ARGV[2]))
local visible = seed + size - suffix
local function token(raw)
	if not raw then return '' end
	local id = string.match(string.sub(raw, 1, 64), '^{"id":"(log%-%d+)"')
	return id or redis.sha1hex(raw)
end
if anchor ~= '' then
	local expected = offset > seed and offset <= visible and redis.call('LINDEX', KEYS[1], suffix + offset - seed - 1)
	if token(expected) ~= anchor then
		offset = seed
		local tail = redis.call('LRANGE', KEYS[1], suffix, size - 1)
		for i, raw in ipairs(tail) do
			if token(raw) == anchor then offset = seed + i; break end
		end
	end
elseif offset > seed then
	-- A cursor issued by an old worker has no identity anchor. Replay the
	-- bounded visitor suffix once to avoid skipping rows shifted by eviction.
	offset = seed
end
local raws = {}
if offset < seed then raws = redis.call('LRANGE', KEYS[1], offset, math.min(seed, offset + pageSize) - 1) end
local seedCount = #raws
local start = suffix + math.max(0, offset - seed)
local remaining = pageSize - #raws
if remaining > 0 and start < size then
	for _, raw in ipairs(redis.call('LRANGE', KEYS[1], start, start + remaining - 1)) do table.insert(raws, raw) end
end
local nextIndex = offset + #raws
local after = nextIndex > seed and token(raws[#raws]) or ''
for i, raw in ipairs(raws) do
	if #raw > tonumber(ARGV[3]) then raws[i] = '' end
end
return {raws, nextIndex < visible and nextIndex or -1, after, seedCount}
`

// Trim from the oldest visitor row. A legacy overflow is drained in
// bounded batches, including when an append arrives between purge ticks.
// Reply with ids only. The old writer always serialized id as the first
// field, even when the message contains an unpaired UTF-16 surrogate.
const MUTATE = INSPECT + `
local cap = tonumber(ARGV[2])
local append = ARGV[4] == 'append'
local over = size - seed
if append then over = math.max(0, over - cap + 1) end
local count = math.min(over, tonumber(ARGV[5]))
local removed = {}
for i = 1, count do
	local raw = redis.call('LINDEX', KEYS[1], seed)
	local id = string.match(string.sub(raw, 1, 64), '^{"id":"(log%-%d+)"')
	if id then table.insert(removed, id) end
	if seed == 0 then
		redis.call('LPOP', KEYS[1])
	else
		redis.call('LSET', KEYS[1], seed, 'evicted-slot')
		redis.call('LREM', KEYS[1], 1, 'evicted-slot')
	end
end
local seq = 0
if append and size - count - seed < cap then
	if redis.call('EXISTS', KEYS[2]) == 0 then
		local now = redis.call('TIME')
		local high = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
		-- At admission there are fewer than cap visitors. A prior recovery
		-- may have assigned ids ahead of the current Redis clock.
		for _, raw in ipairs(redis.call('LRANGE', KEYS[1], seed, -1)) do
			local suffix = string.match(string.sub(raw, 1, 64), '^{"id":"log%-(%d+)"')
			if suffix then high = math.max(high, tonumber(suffix)) end
		end
		for _, id in ipairs(removed) do
			high = math.max(high, tonumber(string.sub(id, 5)))
		end
		redis.call('SET', KEYS[2], string.format('%.0f', high))
	end
	seq = redis.call('INCR', KEYS[2])
	local decimal = redis.call('GET', KEYS[2])
	local raw = '{"id":"log-' .. decimal .. '","seq":' .. decimal .. ',' .. ARGV[6]
	redis.call('RPUSH', KEYS[1], raw)
end
return {seq, removed, count}
`

// Clear visitor rows on the scheduled purge tick while keeping the contiguous
// seed prefix intact. In steady state (over <= cap) remove every visitor row in
// one LTRIM and return all removed ids (at most cap). For a legacy overflow
// (over > cap), return only the newest visible cap ids so reply size, heap
// work, and deletion publications stay bounded to cap, and UNLINK the oversized
// list while restoring the seed prefix.
const PURGE = INSPECT + `
local cap = tonumber(ARGV[2])
local over = size - seed
if over <= 0 then return {{}, 0} end
local removed = {}
local function collectIds(slice)
	for _, raw in ipairs(slice) do
		local id = string.match(string.sub(raw, 1, 64), '^{"id":"(log%-%d+)"')
		if id then table.insert(removed, id) end
	end
end
local function preserveSeq()
	if redis.call('EXISTS', KEYS[2]) ~= 0 then return end
	local now = redis.call('TIME')
	local high = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
	for _, id in ipairs(removed) do
		high = math.max(high, tonumber(string.sub(id, 5)))
	end
	redis.call('SET', KEYS[2], string.format('%.0f', high))
end
if over <= cap then
	collectIds(redis.call('LRANGE', KEYS[1], seed, size - 1))
	if seed == 0 then
		preserveSeq()
		redis.call('UNLINK', KEYS[1])
		redis.call('DEL', KEYS[3])
	else
		redis.call('LTRIM', KEYS[1], 0, seed - 1)
	end
else
	if cap > 0 then collectIds(redis.call('LRANGE', KEYS[1], size - cap, size - 1)) end
	local seeds = seed > 0 and redis.call('LRANGE', KEYS[1], 0, seed - 1) or {}
	if #seeds == 0 then preserveSeq() end
	redis.call('UNLINK', KEYS[1])
	if #seeds == 0 then
		redis.call('DEL', KEYS[3])
	else
		local i = 1
		while i <= #seeds do
			local last = math.min(#seeds, i + 99)
			redis.call('RPUSH', KEYS[1], unpack(seeds, i, last))
			i = last + 1
		end
	end
end
return {removed, over}
`

export function createPaginationLog(client, prefix, limits = PAGINATION_LOG_LIMITS) {
	const keys = [prefix + ':entries', prefix + ':seq', prefix + ':seed-state', prefix + ':seeded']
	const common = [limits.seeded, limits.appended, limits.entryBytes]
	async function run(script, ...args) {
		for (let attempt = 0; attempt < 3; attempt++) {
			const result = await client.eval(script, keys.length, ...keys, ...common, ...args)
			if (result !== null) return result
			await client.eval(SEED, keys.length, ...keys, ...seedRows(Date.now(), limits.seeded))
		}
		throw new Error('Pagination storage could not be initialized')
	}
	return {
		async initialize() {
			await run(INSPECT + 'return 1')
		},
		async page(offset, pageSize, after = '') {
			const [raws, next, anchor, seedCount] = await run(PAGE, offset, pageSize, after)
			const data = []
			for (const [index, raw] of raws.entries()) {
				try {
					const row = JSON.parse(raw)
					// Preserve stored seed bytes so older replicas can still recognize the prefix.
					if (index < seedCount) row.severity = sampleLevels[(row.seq - 1) % sampleLevels.length]
					data.push(row)
				} catch { /* advance past an unreadable row */ }
			}
			const cursor = next < 0 ? null : anchor ? { offset: next, after: anchor } : { offset: next }
			return { data, hasMore: cursor !== null, cursor }
		},
		async append(fields) {
			const body = JSON.stringify(fields).slice(1)
			// Reserve room for two 64-bit decimal ids and the JSON field names.
			if (Buffer.byteLength(body) + 64 > limits.entryBytes) throw new RangeError('Pagination entry too large')
			const [seq, removed, count] = await run(MUTATE, 'append', limits.trimBatch, body)
			return { entry: seq ? { id: 'log-' + seq, seq, ...fields } : null, removed, count }
		},
		async trimAppended() {
			const [, removed, count] = await run(MUTATE, 'trim', limits.trimBatch)
			return { removed, count }
		},
		async purgeAppended() {
			const [removed, count] = await run(PURGE)
			return { removed, count }
		},
		async stats() {
			const result = await client.eval(INSPECT + `
				return {size, size - seed, redis.call('MEMORY', 'USAGE', KEYS[1], 'SAMPLES', 1) or 0}
			`, keys.length, ...keys, ...common)
			const [rows, backlog, bytes] = result ?? [0, 0, 0]
			return { rows, backlog, bytes }
		}
	}
}
