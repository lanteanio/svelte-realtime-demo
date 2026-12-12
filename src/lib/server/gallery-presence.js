// Count users once across tabs and workers. A worker renews one lease per
// identity, irrespective of how many local sockets belong to that user.
const WRITE_MEMBER = `
local user, worker, profile = ARGV[1], ARGV[2], ARGV[3]
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local expires = now + 45000
local generation = redis.call('GET', KEYS[6])
if not generation then
  generation = worker .. ':' .. t[1] .. ':' .. t[2]
  redis.call('SET', KEYS[6], generation)
end
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
local forgotten = redis.call('EXISTS', KEYS[5])
if forgotten == 1 then redis.call('PEXPIRE', KEYS[5], 90000) end
if forgotten == 0 and profile ~= '' and ARGV[4] ~= generation
    and not redis.call('ZSCORE', KEYS[3], worker) then
  -- A pending first write may have crossed erasures. Walk the rotations
  -- since its observed generation: one that names this identity refuses
  -- the write (2). A gap, an expired step or a lost history proves
  -- nothing about it (3), unless the worker vouches for the identity.
  local cursor = generation
  local verdict = 3
  for _, record in ipairs(redis.call('LRANGE', KEYS[7], 0, 31)) do
    local ok, step = pcall(cjson.decode, record)
    if not ok or type(step) ~= 'table' or type(step[1]) ~= 'string'
        or type(step[3]) ~= 'string' or #step[3] ~= 40 or type(step[4]) ~= 'number'
        or step[2] ~= cursor or now - step[4] >= 45000 or now < step[4] then break end
    if step[3] == redis.sha1hex(step[1] .. ':' .. user) then verdict = 2; break end
    cursor = step[1]
    if cursor == ARGV[4] then verdict = 0; break end
  end
  if verdict == 2 or (verdict == 3 and ARGV[5] ~= '1') then return {verdict, generation} end
end
if profile ~= '' and forgotten == 0 then
  redis.call('ZADD', KEYS[3], expires, worker)
  redis.call('PEXPIRE', KEYS[3], 45000)
  if redis.call('GET', KEYS[2]) ~= profile then
    redis.call('INCR', KEYS[4])
  end
  redis.call('SET', KEYS[2], profile, 'PX', 45000)
else
  redis.call('ZREM', KEYS[3], worker)
end
local last = redis.call('ZREVRANGE', KEYS[3], 0, 0, 'WITHSCORES')
if #last == 0 then
  local profileRemoved = redis.call('DEL', KEYS[2])
  local memberRemoved = redis.call('ZREM', KEYS[1], user)
  if profileRemoved + memberRemoved > 0 then redis.call('INCR', KEYS[4]) end
else
  redis.call('ZADD', KEYS[1], last[2], user)
  redis.call('PEXPIRE', KEYS[1], 45000)
end
return {forgotten, generation}
`

const READ_COUNT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
if redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now) > 0 then redis.call('INCR', KEYS[2]) end
return {redis.call('ZCARD', KEYS[1]), redis.call('GET', KEYS[2]) or '0', redis.call('GET', KEYS[3]) or ''}
`

const ACTIVE_IDS = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
return redis.call('ZRANGEBYSCORE', KEYS[1], '(' .. now, '+inf')
`

// Renewals change lease order. Keep a full preview if everyone in it
// is online. Only automatic invitations can replace a departed bidder.
const PUSH_IDS = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local function current()
  -- Leave room to exclude the seller.
  return redis.call('ZRANGEBYSCORE', KEYS[1], '(' .. now, '+inf', 'LIMIT', 0, tonumber(ARGV[1]) + 1)
end
if #ARGV == 2 then return current() end
for i = 3, #ARGV do
  if tonumber(redis.call('ZSCORE', KEYS[1], ARGV[i]) or 0) <= now then
    if ARGV[2] == 'selected' then return false end
    return current()
  end
end
return {unpack(ARGV, 3)}
`

const RENEW_BOARDS = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
for i,id in ipairs(ARGV) do redis.call('ZADD', KEYS[1], now + 45000, id) end
redis.call('PEXPIRE', KEYS[1], 45000)
return 1
`

// One erasure runs once per scope. While the identity's marker refuses its
// writes, a further erasure of it needs no new generation.
const FORGET = `
local generation = redis.call('GET', KEYS[6])
if not generation or redis.call('EXISTS', KEYS[5]) == 0 then
  if generation then
    local t = redis.call('TIME')
    local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
    local record = {generation, ARGV[2], redis.sha1hex(generation .. ':' .. ARGV[1]), now}
    redis.call('LPUSH', KEYS[7], cjson.encode(record))
    redis.call('LTRIM', KEYS[7], 0, 31)
    redis.call('PEXPIRE', KEYS[7], 45000)
  end
  generation = ARGV[2]
  redis.call('SET', KEYS[6], generation)
end
redis.call('SET', KEYS[5], '1', 'PX', 90000)
redis.call('DEL', KEYS[3])
local memberRemoved = redis.call('ZREM', KEYS[1], ARGV[1])
local removed = redis.call('DEL', KEYS[2])
if removed + memberRemoved > 0 then redis.call('INCR', KEYS[4]) end
return {removed, generation}
`

export function createGalleryPresence({ redis, countBoard, now = () => performance.now() }) {
	const db = redis.redis
	if (!db.writeGalleryMember) db.defineCommand('writeGalleryMember', { numberOfKeys: 7, lua: WRITE_MEMBER })
	const worker = crypto.randomUUID()
	const base = redis.key('gallery:{presence}:')
	const online = base + 'online'
	const profileKey = id => base + 'profile:' + id
	const versionKey = base + 'revision'
	const boards = base + 'boards'
	const users = new Map()
	const dirty = new Set()
	const possibleLeaseUntil = new Map()
	const boardJoins = new Set()
	const socketBoards = new WeakMap()
	const activeBoards = new Map()
	const audiences = { online: new Map(), boards: new Map(), recipients: new Map() }
	let currentGeneration = null
	let nextRenew = 0
	let timer
	let inFlight
	let queued
	let sampleNumber = 0
	let lastVersion
	let lastBoards
	let lastProfiles
	let publish
	/** @type {(ws: any) => boolean} */
	let refuses = () => false
	let lastWarning = -Infinity

	function keys(id) {
		return [online, profileKey(id), base + 'owners:' + id, versionKey, base + 'forgot:' + id, base + 'generation', base + 'rotations']
	}

	function open(ws) {
		const { id, name, color } = ws.getUserData()
		if (!id) return
		let entry = users.get(id)
		if (!entry) {
			entry = { sockets: new Set(), generation: currentGeneration, profile: JSON.stringify({ id, name, color }) }
			users.set(id, entry)
			dirty.add(id)
		}
		entry.sockets.add(ws)
		socketBoards.set(ws, new Set())
	}

	function leaveBoard(ws, topic) {
		const held = socketBoards.get(ws)
		if (!held?.delete(topic)) return
		const remaining = activeBoards.get(topic) - 1
		if (remaining) activeBoards.set(topic, remaining)
		else activeBoards.delete(topic)
	}

	function close(ws) {
		for (const topic of socketBoards.get(ws) ?? []) leaveBoard(ws, topic)
		socketBoards.delete(ws)
		const { id } = ws.getUserData()
		const entry = users.get(id)
		if (entry?.sockets.delete(ws) && entry.sockets.size === 0) {
			users.delete(id)
			if ((possibleLeaseUntil.get(id) ?? 0) > now()) {
				dirty.add(id)
				// Other workers can read the roster before our next broadcast.
				requestSample('write').catch(warn)
			} else {
				dirty.delete(id)
				possibleLeaseUntil.delete(id)
			}
		}
	}

	async function flush() {
		if (now() >= nextRenew) {
			for (const [id, entry] of users) if (!entry.forgotten) dirty.add(id)
			for (const topic of activeBoards.keys()) boardJoins.add(topic)
			nextRenew = now() + 15000
		}
		const pending = [...dirty]
		dirty.clear()
		const joined = [...boardJoins]
		boardJoins.clear()
		if (!pending.length && !joined.length) return
		for (let offset = 0; offset < Math.max(pending.length, joined.length); offset += 128) {
			const batch = db.pipeline()
			const ids = pending.slice(offset, offset + 128)
			const boardIds = joined.slice(offset, offset + 128).map(topic => topic.slice(6))
			const writes = []
			try {
				for (const id of ids) {
					const entry = users.get(id)
					if (entry?.forgotten) continue
					// Session revocation closes an erased identity's sockets on
					// every replica, and an anonymous identity exists only on its
					// own connection. A socket that is still open and not refused
					// a flush after an inconclusive history carries a live identity.
					if (entry?.vouch && [...entry.sockets].some(ws => refuses(ws))) {
						entry.forgotten = true
						entry.profile = ''
						continue
					}
					if (entry) possibleLeaseUntil.set(id, now() + 45000)
					else if ((possibleLeaseUntil.get(id) ?? 0) <= now()) {
						possibleLeaseUntil.delete(id)
						continue
					}
					// A delayed registration cannot recreate an erased profile. It
					// needs the Redis lease, the generation observed before this
					// socket joined, or a rotation history that bridges the two
					// without this identity. Otherwise it waits one flush for the
					// revocation check above.
					writes.push({ id, entry })
					batch.writeGalleryMember(...keys(id), id, worker, entry?.profile ?? '', entry?.generation ?? '', entry?.vouch ? '1' : '')
				}
				if (boardIds.length) batch.eval(RENEW_BOARDS, 1, boards, ...boardIds)
				const replies = await batch.exec()
				for (let i = 0; i < replies.length; i++) {
					const [error, reply] = replies[i]
					if (error) throw error
					const write = writes[i]
					if (!write) continue
					const [status, generation] = reply
					currentGeneration = generation
					if (write.entry) {
						write.entry.generation = generation
						write.entry.vouch = status === 3
						if (status === 3) dirty.add(write.id)
						else if (status) {
							write.entry.forgotten = true
							write.entry.profile = ''
						}
						if (status === 2) {
							if (users.get(write.id) === write.entry) users.delete(write.id)
							for (const ws of write.entry.sockets) {
								try { ws.end(1012, 'presence_reconnect') } catch { /* closed during the Redis read */ }
							}
						}
					}
					if (status || !write.entry) possibleLeaseUntil.delete(write.id)
				}
			} catch (error) {
				for (let i = offset; i < pending.length; i++) {
					const id = pending[i]
					if (users.has(id) || (possibleLeaseUntil.get(id) ?? 0) > now()) dirty.add(id)
					else possibleLeaseUntil.delete(id)
				}
				for (let i = offset; i < joined.length; i++) if (activeBoards.has(joined[i])) boardJoins.add(joined[i])
				throw error
			}
		}
	}

	async function boardRows() {
		const candidates = await db.eval(ACTIVE_IDS, 1, boards)
		const rows = await Promise.all(candidates.map(async id => {
			const count = await countBoard('board:' + id)
			if (count > 0) return { id, count }
			return null
		}))
		return rows.filter(Boolean)
	}

	const localDelivery = { relay: false, seq: false }
	function emit(topic, event, data) {
		return publish(topic, event, data, localDelivery) !== false
	}

	function deliver(topics, stamp, data, broadcast) {
		for (const [topic, audience] of topics) {
			if (audience.sent === stamp) continue
			// A loader can see a different value between broadcasts. Send the
			// next value even if it returns to the previous one.
			audience.sent = undefined
			if (broadcast && audience.joined < sampleNumber && emit(topic, 'set', data)) audience.sent = stamp
		}
	}

	async function sample(request) {
		sampleNumber++
		await flush()
		// A first registration after a gap in erasure history needs a
		// second, revocation-checked write before we answer a loader.
		if ((request.online || request.recipients || request.push) && dirty.size) await flush()
		const result = { online: 0, recipients: [] }
		const readProfiles = request.recipients || (request.broadcast && audiences.recipients.size)
		if (request.online || readProfiles || (request.broadcast && audiences.online.size)) {
			const [count, version, generation] = await db.eval(READ_COUNT, 3, online, versionKey, base + 'generation')
			if (generation) currentGeneration = generation
			result.online = count
			deliver(audiences.online, count, count, request.broadcast && (count > 0 || !dirty.size))
			if (readProfiles) {
				// The whole count key can expire between samples with no leave write.
				const stamp = version + ':' + count
				result.recipients = stamp === lastVersion ? lastProfiles : await profiles(await db.eval(ACTIVE_IDS, 1, online))
				if (audiences.recipients.size) {
					lastProfiles = result.recipients
					lastVersion = stamp
				}
				deliver(audiences.recipients, stamp, result.recipients, request.broadcast)
			}
		}
		if ((request.broadcast || request.boards) && audiences.boards.size) {
			const rows = await boardRows()
			const counts = new Map(rows.map(row => [row.id, row.count]))
			for (const [topic, audience] of audiences.boards) {
				// A refused or partial batch needs an authoritative snapshot.
				const previous = audience.sent
				audience.sent = undefined
				let delivered = true
				if (!previous) delivered = emit(topic, 'refreshed', rows)
				else {
					for (const row of rows) {
						if (previous.get(row.id) !== row.count && !emit(topic, 'created', row)) delivered = false
					}
					for (const id of previous.keys()) {
						if (!counts.has(id) && !emit(topic, 'deleted', { id })) delivered = false
					}
				}
				if (delivered) audience.sent = counts
			}
			if (audiences.boards.size) lastBoards = counts
		}
		return result
	}

	async function profiles(ids) {
		const roster = []
		for (let i = 0; i < ids.length; i += 128) {
			const rows = await db.mget(...ids.slice(i, i + 128).map(profileKey))
			for (const raw of rows) if (raw !== null) roster.push(JSON.parse(raw))
		}
		return roster
	}

	// Share a pending read across callers. Once flush has taken its dirty
	// set, later loaders need the next read, even when one is still running.
	function requestSample(kind) {
		if (!queued) {
			const request = {}
			const run = () => {
				queued = undefined
				return sample(request)
			}
			const ready = (inFlight ?? Promise.resolve()).then(run, run).finally(() => {
				if (inFlight === ready) inFlight = undefined
			})
			queued = request
			inFlight = ready
		}
		queued[kind] = true
		return inFlight
	}

	function tick() {
		return requestSample('broadcast')
	}

	function warn() {
		if (now() - lastWarning < 60000) return
		lastWarning = now()
		console.warn('[presence] Gallery counts could not refresh. The next tick will retry.')
	}

	function options(kind) {
		const topics = audiences[kind]
		return {
			onSubscribe(_ctx, topic) {
				const audience = topics.get(topic)
				if (audience) audience.refs++
				// Don't send an earlier sample to a new audience. Later joins
				// still need the regular broadcasts to existing subscribers.
				else topics.set(topic, { refs: 1, sent: undefined, joined: sampleNumber })
			},
			onUnsubscribe(_ctx, topic) {
				const audience = topics.get(topic)
				if (audience && --audience.refs === 0) topics.delete(topic)
				if (!topics.size) {
					if (kind === 'boards') lastBoards = undefined
					if (kind === 'recipients') lastVersion = lastProfiles = undefined
				}
			}
		}
	}

	return {
		open, close, options, refresh: tick,
		async pushRecipients(sellerId, limit, selected) {
			if (selected?.length === 0) return []
			await requestSample('push')
			// A shorter preview still has room for new arrivals.
			const preferred = selected ?? (lastProfiles?.length > limit
				? lastProfiles.slice(0, limit + 1).filter(u => u.id !== sellerId).slice(0, limit).map(u => u.id)
				: [])
			const active = await db.eval(PUSH_IDS, 1, online, limit, selected ? 'selected' : 'online', ...preferred)
			if (!active) return null
			const ids = active.filter(id => id !== sellerId).slice(0, limit)
			const rows = await profiles(ids)
			// A recipient can leave between the index and profile reads.
			return rows.length === ids.length ? rows : null
		},
		joinBoard(ws, topic) {
			const held = socketBoards.get(ws)
			if (!held || held.has(topic) || !/^board:[0-9a-f-]{36}$/i.test(topic)) return
			held.add(topic)
			activeBoards.set(topic, (activeBoards.get(topic) ?? 0) + 1)
			boardJoins.add(topic)
		},
		leaveBoard,
		async initial(kind) {
			if (kind !== 'boards') return (await requestSample(kind))[kind]
			if (lastBoards === undefined) await requestSample('boards')
			return Array.from(lastBoards ?? [], ([id, count]) => ({ id, count }))
		},
		purgeUser(_tenant, id) {
			const entry = users.get(id)
			if (entry) {
				entry.forgotten = true
				entry.profile = ''
			}
			return db.eval(FORGET, 7, ...keys(id), id, crypto.randomUUID()).then(([removed, generation]) => {
				currentGeneration = generation
				return removed
			})
		},
		/**
		 * @param {any} platform
		 * @param {{ refuses?: (ws: any) => boolean }} [options] `refuses` answers
		 *   whether session revocation refuses a socket, so its identity was erased.
		 */
		async start(platform, options = {}) {
			if (timer) return
			if (options.refuses) refuses = options.refuses
			// Publications target subscribers on this worker. Every worker reads
			// the same cluster membership, including a worker without a writer.
			publish = platform.publish.bind(platform)
			timer = setInterval(() => tick().catch(warn), 1000)
			timer.unref?.()
			const generationKey = base + 'generation'
			currentGeneration = await db.eval(`redis.call('SET', KEYS[1], ARGV[1], 'NX')
				return redis.call('GET', KEYS[1])`, 1, generationKey, crypto.randomUUID())
		},
		async stop() {
			clearInterval(timer)
			timer = undefined
			await inFlight?.catch(() => {})
			for (const id of users.keys()) dirty.add(id)
			users.clear()
			await flush()
		}
	}
}
