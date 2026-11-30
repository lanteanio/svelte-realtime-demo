/** Shared auction capacity and lifetime. All deadline arithmetic runs on Redis time. */
export const AUCTION_LIMITS = Object.freeze({ activePerSeller: 3, maxLeaseMs: 61_500, batch: 32 })

const ACTIVE = 'demos:auctions:active'
const EXPIRIES = 'demos:auctions:expiry'
const ADOPTION = 'demos:auctions:adoption'
const SELLERS = 'demos:auctions:seller:'
const keys = [ACTIVE, EXPIRIES, ADOPTION]

// An old writer stored plain hash fields. Adopt those rows in bounded scan
// passes and keep the original hash readable. Give an unknown row at most
// one full run of grace: its former worker's clock cannot prove it is dead.
// The deadline index also lets the cron announce native field expiration
// and repairs a rolling writer's plain HSET, which clears field expiration.
const OWNER = `
local function ownerOf(raw)
	if not raw then return false end
	-- JSON.stringify kept the UUID as a plain property, even if an old item
	-- contained an unpaired UTF-16 surrogate that Redis cjson rejects.
	local id = string.match(raw, '"sellerId":"([%x%-]+)"')
	if id and #id == 36 then return id end
	local ok, lot = pcall(cjson.decode, raw)
	return ok and type(lot) == 'table' and type(lot.sellerId) == 'string' and lot.sellerId
end
`

const STORAGE = OWNER + `
local active, expiry, adoption = KEYS[1], KEYS[2], KEYS[3]
local sellerPrefix, maxLease, batch = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local function fieldExpires(id, deadline)
	local reply = redis.pcall('HPEXPIREAT', active, deadline, 'FIELDS', 1, id)
	-- Older Redis stores use the same deadline index and leader cleanup.
	if reply.err and not string.find(string.lower(reply.err), 'unknown') then error(reply.err) end
end
local function reserve(seller, id, deadline)
	redis.call('ZADD', seller, deadline, id)
	local latest = redis.call('ZRANGE', seller, -1, -1, 'WITHSCORES')
	redis.call('PEXPIREAT', seller, latest[2])
end
local function adopt(id, raw)
	local deadline = tonumber(redis.call('ZSCORE', expiry, id))
	local native = redis.pcall('HPEXPIRETIME', active, 'FIELDS', 1, id)
	local anchored = tonumber(native[1])
	if not deadline then
		deadline = anchored and anchored > 0 and anchored or now + maxLease
		redis.call('ZADD', expiry, deadline, id)
		redis.call('PEXPIRE', expiry, 2 * maxLease)
		-- An existing native deadline proves that the field was already
		-- adopted, even if its deadline index was independently evicted.
		if not anchored or anchored < 0 then
			local owner = ownerOf(raw)
			if owner then reserve(sellerPrefix .. owner, id, deadline) end
		end
	end
	if anchored ~= deadline then fieldExpires(id, deadline) end
	return deadline
end
local function scan(field)
	local cursor = redis.call('HGET', adoption, field) or '0'
	local result = redis.call('HSCAN', active, cursor, 'COUNT', batch)
	for i = 1, #result[2], 2 do adopt(result[2][i], result[2][i + 1]) end
	if result[1] == '0' then redis.call('HDEL', adoption, field)
	else redis.call('HSET', adoption, field, result[1]) end
	return result[1] == '0'
end
local function expire()
	local due = redis.call('ZRANGEBYSCORE', expiry, '-inf', now, 'LIMIT', 0, batch)
	if #due > 0 then
		redis.call('HDEL', active, unpack(due))
		redis.call('ZREM', expiry, unpack(due))
	end
	return due
end
local function prepared(target)
	if ARGV[#ARGV] == 'verified' then return true end
	if redis.call('HLEN', active) > batch then return false end
	for _, id in ipairs(redis.call('HKEYS', active)) do
		local deadline = tonumber(redis.call('ZSCORE', expiry, id))
		local raw
		if not deadline then
			raw = redis.call('HGET', active, id)
			deadline = adopt(id, raw)
		end
		if target and deadline > now and not redis.call('ZSCORE', target, id) then
			local owner = ownerOf(raw or redis.call('HGET', active, id))
			if owner and sellerPrefix .. owner == target then reserve(target, id, deadline) end
		end
	end
	return true
end
`

const LIST = STORAGE + `
if not prepared(KEYS[4]) then return {-1, {}} end
local due = expire()
local seller, id, row, hold, cap = KEYS[4], ARGV[4], ARGV[5], tonumber(ARGV[6]), tonumber(ARGV[7])
-- A large watched snapshot supplies this seller's extant IDs. Rebuild any
-- lost charge only for a caller who is authorized to list for that seller.
for i = 8, #ARGV - 1 do
	local held = tonumber(redis.call('ZSCORE', expiry, ARGV[i]))
	if held and held > now and not redis.call('ZSCORE', seller, ARGV[i]) then reserve(seller, ARGV[i], held) end
end
redis.call('ZREMRANGEBYSCORE', seller, '-inf', now)
-- A rolling settler or an incomplete historic reservation may have removed
-- the row alone. Only an extant lot counts toward its seller's capacity.
for _, previous in ipairs(redis.call('ZRANGE', seller, 0, cap - 1)) do
	if redis.call('HEXISTS', active, previous) == 0 then redis.call('ZREM', seller, previous) end
end
if redis.call('ZCARD', seller) >= cap then return {0, due} end
local deadline = now + hold
redis.call('HSET', active, id, row)
redis.call('ZADD', expiry, deadline, id)
redis.call('PEXPIRE', expiry, 2 * maxLease)
reserve(seller, id, deadline)
fieldExpires(id, deadline)
return {1, due}
`

const UPDATE = STORAGE + `
local id = ARGV[4]
local raw = redis.call('HGET', active, id)
if not raw then return 0 end
local deadline = adopt(id, raw)
if deadline <= now then return 0 end
redis.call('HSET', active, id, ARGV[5])
fieldExpires(id, deadline)
return 1
`

const SETTLE = `
local removed = redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[3], ARGV[1])
-- A delayed run can reach settle after native expiry but before the leader
-- announced it. Leave that pending deletion for its owner.
if removed == 1 then redis.call('ZREM', KEYS[2], ARGV[1]) end
return removed
`

const MAINTAIN = STORAGE + `
scan('sweep')
return expire()
`

// A forget during a rolling upgrade adopts the subject's existing records
// before deleting the seller index. The subsequent scan recognizes their
// deadline entries, so it leaves the erased index alone.
const FORGET = STORAGE + `
if not prepared() then return {-1, {}} end
return {redis.call('DEL', KEYS[4]), {}}
`
const ADOPT_IDS = STORAGE + `
for i = 4, #ARGV do
	local raw = redis.call('HGET', active, ARGV[i])
	if raw and not redis.call('ZSCORE', expiry, ARGV[i]) then adopt(ARGV[i], raw) end
end
`

const INSPECT_IDS = OWNER + `
local missing, owned = {}, {}
for i = 2, #ARGV do
	local id = ARGV[i]
	local deadline = redis.call('ZSCORE', KEYS[2], id)
	if not deadline then table.insert(missing, id)
	elseif ARGV[1] ~= '' and ownerOf(redis.call('HGET', KEYS[1], id)) == ARGV[1] then
		table.insert(owned, {id, deadline})
	end
end
return {missing, owned}
`

function common(limits) { return [SELLERS, limits.maxLeaseMs, limits.batch] }

const verificationSlots = new WeakMap()

// HLEN and ZCARD can match with different IDs during a rolling upgrade. A
// small hash can be checked in the admission script. For a larger one, walk
// bounded pages and WATCH the active hash through the final atomic decision.
// A legacy row is adopted once. A changed snapshot receives a fresh pass.
async function guarded(client, script, seller, limits, rest = []) {
	const args = [4, ...keys, SELLERS + seller, ...common(limits), ...rest]
	const quick = await client.eval(script, ...args, 'unchecked')
	if (quick[0] !== -1) return quick

	const active = verificationSlots.get(client) ?? 0
	if (active >= 4) throw new Error('Auction history checks are busy. Retry.')
	const watcher = client.duplicate({ lazyConnect: true })
	verificationSlots.set(client, active + 1)
	try {
		await watcher.connect()
		let namesOnly = true
		for (let attempt = 0; attempt < 4; attempt++) {
			await watcher.watch(ACTIVE, EXPIRIES, SELLERS + seller)
			let owned = new Map()
			let cursor = '0'
			let adopted = false
			do {
				let page
				if (namesOnly) {
					try { page = await watcher.call('HSCAN', ACTIVE, cursor, 'COUNT', limits.batch, 'NOVALUES') }
					catch (error) {
						if (!/syntax|unknown.*novalues/i.test(error?.message)) throw error
						namesOnly = false
					}
				}
				if (!namesOnly) page = await watcher.hscan(ACTIVE, cursor, 'COUNT', limits.batch)
				cursor = page[0]
				const ids = namesOnly ? page[1] : page[1].filter((_value, index) => index % 2 === 0)
				if (!ids.length) continue
				// Small encoded hashes can return more than COUNT in one page.
				for (let i = 0; i < ids.length; i += limits.batch) {
					const group = ids.slice(i, i + limits.batch)
					const owner = script === LIST ? seller : ''
					const [missing, matching] = await watcher.eval(INSPECT_IDS, 2, ACTIVE, EXPIRIES, owner, ...group)
					for (const [id, deadline] of matching) owned.set(id, Number(deadline))
					// Keep the longest remaining leases. A deadline can pass between
					// this scan and EXEC, even when the watched keys stay unchanged.
					if (owned.size > limits.activePerSeller) {
						const latest = [...owned].sort((a, b) => b[1] - a[1]).slice(0, limits.activePerSeller)
						owned = new Map(latest)
					}
					if (missing.length) {
						await client.eval(ADOPT_IDS, 3, ...keys, ...common(limits), ...missing)
						adopted = true
					}
				}
			} while (cursor !== '0')
			if (adopted) { await watcher.unwatch(); continue }
			const transaction = await watcher.multi().eval(script, ...args, ...owned.keys(), 'verified').exec()
			if (!transaction) continue
			const [[error, result]] = transaction
			if (error) throw error
			return result
		}
		throw new Error('Auction history changed during admission. Retry.')
	} finally {
		verificationSlots.set(client, verificationSlots.get(client) - 1)
		watcher.disconnect()
	}
}

export async function forgetSeller(client, userId) {
	const [removed] = await guarded(client, FORGET, userId, AUCTION_LIMITS)
	return removed
}

/** @param {import('ioredis').Redis} client */
export function createAuctionLots(client, limits = AUCTION_LIMITS) {
	const args = common(limits)
	return {
		async time() {
			const [seconds, micros] = await client.time()
			return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000)
		},
		async list(lot, holdMs, onExpired = (_id) => {}) {
			if (!Number.isSafeInteger(holdMs) || holdMs <= 0 || holdMs > limits.maxLeaseMs) {
				throw new RangeError('Invalid auction reservation duration')
			}
			const [result, expired] = await guarded(client, LIST, lot.sellerId, limits,
				[lot.id, JSON.stringify(lot), holdMs, limits.activePerSeller])
			for (const id of expired) onExpired(id)
			return result === 1
		},
		async update(lot) {
			return (await client.eval(UPDATE, 3, ...keys, ...args, lot.id, JSON.stringify(lot))) === 1
		},
		async settle(lot) {
			return (await client.eval(SETTLE, 3, ACTIVE, EXPIRIES, SELLERS + lot.sellerId, lot.id)) === 1
		},
		async maintain() {
			return /** @type {string[]} */ (await client.eval(MAINTAIN, 3, ...keys, ...args))
		}
	}
}
