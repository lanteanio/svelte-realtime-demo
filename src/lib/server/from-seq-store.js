// Reserve the sequence and the full loader row in one Redis operation.
// If the command executes but its reply never arrives, the next leader
// must pick up that row before allocating another sequence.
const RESERVE = `
	local pending = redis.call('HGET', KEYS[2], 'pending')
	if pending then return pending end
	local seq = tonumber(redis.call('GET', KEYS[1]) or '0') + 1
	local phrase = ARGV[4 + seq % (#ARGV - 3)]
	local row = cjson.encode({
		id = ARGV[1] .. seq, seq = seq, ts = tonumber(ARGV[2]),
		message = phrase .. ' #' .. seq, tier = 'live'
	})
	redis.call('HSET', KEYS[2], tostring(seq), row, 'pending', row)
	redis.call('SET', KEYS[1], seq)
	local expired = seq - tonumber(ARGV[3])
	if expired > 0 then redis.call('HDEL', KEYS[2], tostring(expired)) end
	return row
`

// A late publisher must never acknowledge a successor's tick. If a
// publisher stops after sending but before this acknowledgement, the
// next tick uses the same CRUD id, timestamp and sequence.
const ACK = `
	if redis.call('HGET', KEYS[1], 'pending') == ARGV[1] then
		return redis.call('HDEL', KEYS[1], 'pending')
	end
	return 0
`

export async function publishTick(store, counter, rows, prefix, ts, retain, phrases, publish) {
	const raw = await store.eval(RESERVE, 2, counter, rows, prefix, ts, retain, ...phrases)
	if (typeof raw !== 'string') throw new Error('Missing tick reservation')
	await publish(JSON.parse(raw))
	await store.eval(ACK, 1, rows, raw)
}

// An idle scope can commit without broadcasting. Conversely, local fanout
// on a storage failure cannot fill the gap for a disconnected visitor.
export async function publishReplayRow(scopes, write) {
	const results = await Promise.all(scopes.map(write))
	if (results.some(result => result.outcome !== 'committed')) {
		throw new Error('Replay storage did not confirm the tick in every scope')
	}
}
