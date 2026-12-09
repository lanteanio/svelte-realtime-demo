// Count users once across tabs and workers. A worker renews one lease per
// identity, irrespective of how many local sockets belong to that user.
const WRITE_MEMBER = `
local user, worker, profile = ARGV[1], ARGV[2], ARGV[3]
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local expires = now + 45000
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
local forgotten = redis.call('EXISTS', KEYS[5])
if forgotten == 1 then redis.call('PEXPIRE', KEYS[5], 90000) end
if profile ~= '' and forgotten == 0 then
  redis.call('ZADD', KEYS[3], expires, worker)
  redis.call('PEXPIRE', KEYS[3], 45000)
  if redis.call('HGET', KEYS[2], user) ~= profile then
    redis.call('INCR', KEYS[4])
  end
  redis.call('HSET', KEYS[2], user, profile)
  redis.call('HPEXPIRE', KEYS[2], 45000, 'FIELDS', 1, user)
else
  redis.call('ZREM', KEYS[3], worker)
end
local last = redis.call('ZREVRANGE', KEYS[3], 0, 0, 'WITHSCORES')
if #last == 0 then
  local profileRemoved = redis.call('HDEL', KEYS[2], user)
  local memberRemoved = redis.call('ZREM', KEYS[1], user)
  if profileRemoved + memberRemoved > 0 then redis.call('INCR', KEYS[4]) end
else
  redis.call('ZADD', KEYS[1], last[2], user)
  redis.call('PEXPIRE', KEYS[1], 45000)
end
return forgotten
`

const READ_COUNT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
if redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now) > 0 then redis.call('INCR', KEYS[2]) end
return {redis.call('ZCARD', KEYS[1]), redis.call('GET', KEYS[2]) or '0'}
`

const FORGET = `
redis.call('SET', KEYS[5], '1', 'PX', 90000)
redis.call('DEL', KEYS[3])
local memberRemoved = redis.call('ZREM', KEYS[1], ARGV[1])
local removed = redis.call('HDEL', KEYS[2], ARGV[1])
if removed + memberRemoved > 0 then redis.call('INCR', KEYS[4]) end
return removed
`

export function createGalleryPresence({ redis, countBoard, now = Date.now }) {
	const db = redis.redis
	if (!db.writeGalleryMember) db.defineCommand('writeGalleryMember', { numberOfKeys: 5, lua: WRITE_MEMBER })
	const worker = crypto.randomUUID()
	const base = redis.key('gallery:{presence}:')
	const online = base + 'online'
	const profiles = base + 'profiles'
	const versionKey = base + 'revision'
	const boards = base + 'boards'
	const users = new Map()
	const dirty = new Set()
	const possibleLeaseUntil = new Map()
	const boardJoins = new Set()
	const socketBoards = new WeakMap()
	const activeBoards = new Map()
	const audiences = { online: new Map(), boards: new Map(), recipients: new Map() }
	let nextRenew = 0
	let timer
	let inFlight
	let lastCount
	let lastVersion
	let lastBoards
	let lastProfiles
	let publish
	let lastWarning = -Infinity

	function keys(id) {
		return [online, profiles, base + 'owners:' + id, versionKey, base + 'forgot:' + id]
	}

	function open(ws) {
		const { id, name, color } = ws.getUserData()
		if (!id) return
		let entry = users.get(id)
		if (!entry) {
			entry = { sockets: new Set(), profile: JSON.stringify({ id, name, color }) }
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
			if ((possibleLeaseUntil.get(id) ?? 0) > now()) dirty.add(id)
			else {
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
					if (entry) possibleLeaseUntil.set(id, now() + 45000)
					else if ((possibleLeaseUntil.get(id) ?? 0) <= now()) {
						possibleLeaseUntil.delete(id)
						continue
					}
					writes.push({ id, entry })
					batch.writeGalleryMember(...keys(id), id, worker, entry?.profile ?? '')
				}
				if (boardIds.length) {
					// Set and expire together: a disconnected pipeline must
					// never create permanent board-index fields.
					batch.eval(`for i,id in ipairs(ARGV) do
						redis.call('HSET', KEYS[1], id, '1')
						redis.call('HPEXPIRE', KEYS[1], 45000, 'FIELDS', 1, id)
					end return 1`, 1, boards, ...boardIds)
				}
				const replies = await batch.exec()
				for (let i = 0; i < replies.length; i++) {
					const [error, forgotten] = replies[i]
					if (error) throw error
					const write = writes[i]
					if (!write) continue
					if (forgotten && write.entry) write.entry.forgotten = true
					if (forgotten || !write.entry) possibleLeaseUntil.delete(write.id)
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
		const candidates = await db.hkeys(boards)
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

	async function sample() {
		await flush()
		if (audiences.online.size || audiences.recipients.size) {
			const [count, version] = await db.eval(READ_COUNT, 2, online, versionKey)
			if (audiences.online.size) lastCount = count
			for (const [topic, audience] of audiences.online) {
				if (audience.sent !== count && emit(topic, 'set', count)) audience.sent = count
			}
			// The whole count key can expire between samples with no leave write.
			const rosterStamp = version + ':' + count
			if (audiences.recipients.size && rosterStamp !== lastVersion) {
				const rows = await db.hvals(profiles)
				if (audiences.recipients.size) {
					lastProfiles = rows.map(raw => JSON.parse(raw))
					lastVersion = rosterStamp
				}
			}
			for (const [topic, audience] of audiences.recipients) {
				if (audience.sent !== rosterStamp && emit(topic, 'set', lastProfiles)) audience.sent = rosterStamp
			}
		}
		if (audiences.boards.size) {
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
	}

	function tick() {
		return inFlight ??= sample().finally(() => { inFlight = undefined })
	}

	function options(kind) {
		const topics = audiences[kind]
		return {
			onSubscribe(_ctx, topic) {
				const audience = topics.get(topic)
				if (audience) audience.refs++
				else topics.set(topic, { refs: 1, sent: undefined })
			},
			onUnsubscribe(_ctx, topic) {
				const audience = topics.get(topic)
				if (audience && --audience.refs === 0) topics.delete(topic)
				if (!topics.size) {
					if (kind === 'online') lastCount = undefined
					if (kind === 'boards') lastBoards = undefined
					if (kind === 'recipients') lastVersion = lastProfiles = undefined
				}
			}
		}
	}

	return {
		open, close, options, refresh: tick,
		joinBoard(ws, topic) {
			const held = socketBoards.get(ws)
			if (!held || held.has(topic) || !/^board:[0-9a-f-]{36}$/i.test(topic)) return
			held.add(topic)
			activeBoards.set(topic, (activeBoards.get(topic) ?? 0) + 1)
			boardJoins.add(topic)
		},
		leaveBoard,
		async initial(kind) {
			const cached = () => kind === 'online' ? lastCount : kind === 'boards' ? lastBoards : lastProfiles
			if (cached() === undefined) {
				// An in-flight sample may already have passed this audience.
				if (inFlight) await inFlight
				if (cached() === undefined) await tick()
			}
			if (kind === 'online') return lastCount ?? 0
			if (kind === 'recipients') return lastProfiles ?? []
			return Array.from(lastBoards ?? [], ([id, count]) => ({ id, count }))
		},
		purgeUser(_tenant, id) { return db.eval(FORGET, 5, ...keys(id), id) },
		start(platform) {
			if (timer) return
			// Publications target subscribers on this worker. Every worker reads
			// the same cluster membership, including a worker without a writer.
			publish = platform.publish.bind(platform)
			timer = setInterval(() => tick().catch(() => {
				if (now() - lastWarning < 60000) return
				lastWarning = now()
				console.warn('[presence] Gallery counts could not refresh. The next tick will retry.')
			}), 1000)
			timer.unref?.()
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
