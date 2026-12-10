/** Atomic flash-sale purchase shared by every replica. */

const BUYER_NAME_MAX = 40

// Redis keeps the writes a script made before it failed, so every check on
// what the caller sent runs before the first write, and the sale is stored as
// the caller's JSON with the generation appended as text instead of being
// decoded: no buyer-supplied string can stop the script after it moved stock.
const BUY_SCRIPT = `
local raw = ARGV[1]
local cap = tonumber(ARGV[2])
if not string.find(raw, '^{".*}$') or not cap or cap < 1 then
  return redis.error_reply('purchase needs a JSON object and a positive cap')
end
local stock = tonumber(redis.call('GET', KEYS[1])) or 0
if stock <= 0 then return {} end
local generation = tonumber(redis.call('GET', KEYS[5])) or 0
local sale = string.sub(raw, 1, -2) .. ',"generation":' .. string.format('%d', generation) .. '}'
stock = redis.call('DECR', KEYS[1])
local sold = redis.call('INCR', KEYS[2])
local revision = redis.call('INCR', KEYS[3])
redis.call('LPUSH', KEYS[4], sale)
local evicted = redis.call('LRANGE', KEYS[4], cap, -1)
redis.call('LTRIM', KEYS[4], 0, cap - 1)
return { stock, sold, revision, generation, evicted }
`

/**
 * The name the public sales feed shows for a buyer. A legacy identity cookie
 * can carry any 1-40 UTF-16 units, so cut at a pair boundary and replace a
 * lone surrogate with U+FFFD: JSON.stringify writes one as an escape that
 * strict JSON decoders, Redis cjson among them, refuse.
 */
export function buyerName(value) {
	if (typeof value !== 'string' || value.length === 0) return '(unknown)'
	let out = value
	if (out.length > BUYER_NAME_MAX) {
		out = out.slice(0, BUYER_NAME_MAX)
		const last = out.charCodeAt(BUYER_NAME_MAX - 1)
		if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1)
	}
	return out.toWellFormed()
}

/** The sale row one purchase stores and publishes, before its generation is known. */
export function saleRecord(product, user, ts = Date.now()) {
	return {
		id: crypto.randomUUID(),
		productId: product.id,
		productName: product.name,
		salePrice: product.salePrice,
		buyerId: user?.id ?? null,
		buyerName: buyerName(user?.name),
		buyerColor: user?.color ?? '#888888',
		ts
	}
}

/**
 * Take one unit and record its sale in one Redis step. Resolves null when the
 * product is sold out, otherwise the new stock, sold count, product revision,
 * the sales generation stamped on the row, and the raw rows past `cap` that
 * the list dropped.
 */
export async function purchase(client, keys, sale, cap) {
	const reply = await client.eval(BUY_SCRIPT, 5, keys.stock, keys.sold, keys.revision, keys.sales, keys.generation, JSON.stringify(sale), String(cap))
	if (reply.length === 0) return null
	const [stock, sold, revision, generation, evicted] = reply
	return { stock, sold, revision, generation, evicted }
}
