import { publish } from 'svelte-realtime/server'

/**
 * The demo's tenants: the two fictional companies /demos/tenants switches a
 * session between. A session's tenant is one of these or null.
 */
export const DEMO_TENANTS = Object.freeze(['acme', 'globex'])

const DEFAULT_TENANT_GRACE_MS = 35_000
const DEFAULT_TENANT_HEARTBEAT_MS = 10_000
const DEFAULT_TENANT_TTL_SEC = 30
const TENANT_CHANNEL_SUFFIX = 'demo:active-tenants:events'
const TENANT_HASH_PREFIX = 'demo:active-tenants:'
const TRANSIENT_OPTIONS = Object.freeze({ seq: false })

/** @param {unknown} value */
export function isDemoTenant(value) {
	return typeof value === 'string' && DEMO_TENANTS.includes(value)
}

/**
 * Cluster-aware, fail-open tracker of active demo tenant scopes.
 *
 * Keeps shared frames that no resume can ask for again (note drags, platform
 * ticks) from fanning out 3x (public + acme + globex) when no visitor in the
 * cluster is using a tenant scope. Sequenced publishes do not consult it: a
 * scope that skipped one would report the gap as filled to a visitor who
 * resumes there later. Fails open (reports every tenant active) before
 * activation, while Redis is disconnected, or when running in isolated unit
 * tests without a tracker installed.
 *
 * Platform broadcasts honor a reconnect grace window after the last socket in a
 * tenant disconnects. Unsequenced transient frames skip inactive tenants
 * immediately once live sockets reach 0.
 *
 * @param {{
 *   redis: { redis: any, duplicate: () => any, key?: (name: string) => string },
 *   instanceId?: string,
 *   graceMs?: number,
 *   heartbeatMs?: number,
 *   ttlSec?: number,
 *   now?: () => number
 * }} options
 */
export function createTenantScopeTracker({
	redis,
	instanceId = crypto.randomUUID(),
	graceMs = DEFAULT_TENANT_GRACE_MS,
	heartbeatMs = DEFAULT_TENANT_HEARTBEAT_MS,
	ttlSec = DEFAULT_TENANT_TTL_SEC,
	now = Date.now
}) {
	const keyOf = (name) => typeof redis.key === 'function' ? redis.key(name) : name
	const channel = keyOf(TENANT_CHANNEL_SUFFIX)
	const hashKey = (tenant) => keyOf(TENANT_HASH_PREFIX + tenant)
	const liveTtlMs = ttlSec * 1000
	const hashTtlSec = Math.max(ttlSec, Math.ceil(graceMs / 1000) + 5)

	/** @type {Map<string, number>} */
	const localCounts = new Map()
	/** @type {Map<string, number>} */
	const localIdleUntil = new Map()
	/** @type {WeakMap<object, string>} */
	const trackedSockets = new WeakMap()
	/** @type {Map<string, Map<string, number>>} */
	const remoteLive = new Map(DEMO_TENANTS.map((tenant) => [tenant, new Map()]))
	/** @type {Map<string, Map<string, number>>} */
	const remoteIdleUntil = new Map(DEMO_TENANTS.map((tenant) => [tenant, new Map()]))
	/** @type {Map<string, Map<string, number>>} */
	const remoteEventSeq = new Map(DEMO_TENANTS.map((tenant) => [tenant, new Map()]))

	let active = false
	let synced = false
	let stopped = false
	let eventSeq = 0
	let redisClockOffsetMs = 0
	/** @type {any} */
	let sub = null
	/** @type {ReturnType<typeof setInterval> | null} */
	let timer = null

	function parseRedisTime(entry, fallback) {
		if (!entry || entry[0] || !Array.isArray(entry[1]) || entry[1].length < 2) return fallback
		const sec = Number(entry[1][0])
		const usec = Number(entry[1][1])
		if (!Number.isFinite(sec) || !Number.isFinite(usec)) return fallback
		return sec * 1000 + Math.floor(usec / 1000)
	}

	function recordRemote(tenant, remoteId, payload) {
		if (remoteId === instanceId || !isDemoTenant(tenant) || !payload || typeof payload !== 'object') return
		const liveMap = remoteLive.get(tenant)
		const idleMap = remoteIdleUntil.get(tenant)
		const seqMap = remoteEventSeq.get(tenant)
		if (!liveMap || !idleMap || !seqMap) return
		const t = now()
		seqMap.set(remoteId, ++eventSeq)
		if (payload.mode === 'on' || payload.op === 'on') {
			const ttl = typeof payload.ttlMs === 'number' && payload.ttlMs > 0 ? Math.min(payload.ttlMs, liveTtlMs * 2) : liveTtlMs
			liveMap.set(remoteId, t + ttl)
			idleMap.delete(remoteId)
		} else if (payload.mode === 'idle' || payload.op === 'idle') {
			liveMap.delete(remoteId)
			const remaining = typeof payload.remainingMs === 'number' && Number.isFinite(payload.remainingMs)
				? Math.min(Math.max(0, payload.remainingMs), graceMs)
				: graceMs
			if (remaining > 0) idleMap.set(remoteId, t + remaining)
			else idleMap.delete(remoteId)
		} else if (payload.op === 'off') {
			liveMap.delete(remoteId)
			idleMap.delete(remoteId)
		}
	}

	function observeAnnounce(promise) {
		Promise.resolve(promise).then((results) => {
			if (Array.isArray(results) && results.some((entry) => entry && entry[0])) {
				synced = false
			}
		}, () => {
			synced = false
		})
	}

	function announceOn(tenant) {
		const redisNow = now() + redisClockOffsetMs
		const rawEntry = JSON.stringify({ mode: 'on', expiresAt: redisNow + liveTtlMs })
		const rawMsg = JSON.stringify({ op: 'on', tenant, id: instanceId, ttlMs: liveTtlMs })
		try {
			const pipe = redis.redis.pipeline()
			pipe.publish(channel, rawMsg)
			pipe.hset(hashKey(tenant), instanceId, rawEntry)
			pipe.expire(hashKey(tenant), hashTtlSec)
			observeAnnounce(pipe.exec())
		} catch {
			synced = false
		}
	}

	function announceIdle(tenant, until) {
		const t = now()
		const remainingMs = Math.max(0, until - t)
		const redisNow = t + redisClockOffsetMs
		const rawEntry = JSON.stringify({ mode: 'idle', until: redisNow + remainingMs })
		const rawMsg = JSON.stringify({ op: 'idle', tenant, id: instanceId, remainingMs })
		try {
			const pipe = redis.redis.pipeline()
			pipe.publish(channel, rawMsg)
			pipe.hset(hashKey(tenant), instanceId, rawEntry)
			pipe.expire(hashKey(tenant), hashTtlSec)
			observeAnnounce(pipe.exec())
		} catch {
			synced = false
		}
	}

	async function syncAll() {
		if (stopped || !active) return
		const localBefore = now()
		const syncSeq = eventSeq
		const redisEstimate = localBefore + redisClockOffsetMs
		const pipe = redis.redis.pipeline()
		const hasTime = typeof pipe.time === 'function'
		let cmdIndex = 0
		if (hasTime) {
			pipe.time()
			cmdIndex++
		}
		/** @type {Array<[string, number]>} */
		const hgetallIndices = []
		for (const tenant of DEMO_TENANTS) {
			if ((localCounts.get(tenant) || 0) > 0) {
				pipe.hset(hashKey(tenant), instanceId, JSON.stringify({ mode: 'on', expiresAt: redisEstimate + liveTtlMs }))
				pipe.expire(hashKey(tenant), hashTtlSec)
				cmdIndex += 2
			} else {
				const until = localIdleUntil.get(tenant) || 0
				if (until > localBefore) {
					const remaining = until - localBefore
					pipe.hset(hashKey(tenant), instanceId, JSON.stringify({ mode: 'idle', until: redisEstimate + remaining }))
					pipe.expire(hashKey(tenant), hashTtlSec)
					cmdIndex += 2
				} else {
					localIdleUntil.delete(tenant)
					pipe.hdel(hashKey(tenant), instanceId)
					cmdIndex += 1
				}
			}
			hgetallIndices.push([tenant, cmdIndex++])
			pipe.hgetall(hashKey(tenant))
		}
		const results = await pipe.exec()
		if (stopped || !active || !Array.isArray(results)) return

		const localAfter = now()
		const redisNow = hasTime ? parseRedisTime(results[0], localAfter + redisClockOffsetMs) : localAfter
		if (hasTime) redisClockOffsetMs = redisNow - localAfter

		for (const [tenant, idx] of hgetallIndices) {
			const entry = results[idx]
			if (!entry || entry[0] || !entry[1] || typeof entry[1] !== 'object') {
				throw entry?.[0] ?? new Error('tenant scope sync failed')
			}
			const hash = entry[1]
			const prevLive = remoteLive.get(tenant)
			const prevIdle = remoteIdleUntil.get(tenant)
			const seqMap = remoteEventSeq.get(tenant)
			const nextLive = new Map()
			const nextIdle = new Map()
			for (const [remoteId, raw] of Object.entries(hash)) {
				if (remoteId === instanceId || typeof raw !== 'string') continue
				try {
					const parsed = JSON.parse(raw)
					if (parsed?.mode === 'on' && typeof parsed.expiresAt === 'number' && parsed.expiresAt > redisNow) {
						nextLive.set(remoteId, localAfter + (parsed.expiresAt - redisNow))
					} else if (parsed?.mode === 'idle' && typeof parsed.until === 'number' && parsed.until > redisNow) {
						nextIdle.set(remoteId, localAfter + Math.min(parsed.until - redisNow, graceMs))
					}
				} catch { /* ignore malformed hash field */ }
			}
			// Preserve any pub/sub transitions received while this pipeline was in flight.
			if (seqMap) {
				for (const [remoteId, seq] of seqMap) {
					if (seq <= syncSeq) {
						if (!nextLive.has(remoteId) && !nextIdle.has(remoteId)) seqMap.delete(remoteId)
						continue
					}
					nextLive.delete(remoteId)
					nextIdle.delete(remoteId)
					const liveExp = prevLive?.get(remoteId)
					if (liveExp !== undefined && liveExp > localAfter) {
						nextLive.set(remoteId, liveExp)
						continue
					}
					const idleExp = prevIdle?.get(remoteId)
					if (idleExp !== undefined && idleExp > localAfter) {
						nextIdle.set(remoteId, idleExp)
					}
				}
			}
			remoteLive.set(tenant, nextLive)
			remoteIdleUntil.set(tenant, nextIdle)
		}
	}

	function onMessage(ch, message) {
		if (ch !== channel || typeof message !== 'string') return
		try {
			const parsed = JSON.parse(message)
			if (parsed && typeof parsed.id === 'string' && typeof parsed.tenant === 'string') {
				recordRemote(parsed.tenant, parsed.id, parsed)
			}
		} catch { /* ignore malformed event */ }
	}

	async function subscribeAndSync() {
		if (stopped || !active || !sub) return
		try {
			await sub.subscribe(channel)
			await syncAll()
			if (!stopped && active) synced = true
		} catch {
			synced = false
		}
	}

	function hasLiveRemote(tenant, t) {
		const map = remoteLive.get(tenant)
		if (!map || map.size === 0) return false
		for (const [id, expiresAt] of map) {
			if (expiresAt > t) return true
			map.delete(id)
		}
		return false
	}

	function hasIdleRemote(tenant, t) {
		const map = remoteIdleUntil.get(tenant)
		if (!map || map.size === 0) return false
		for (const [id, until] of map) {
			if (until > t) return true
			map.delete(id)
		}
		return false
	}

	return {
		open(ws) {
			if (!ws || typeof ws !== 'object' || trackedSockets.has(ws)) return
			let tenant = null
			try { tenant = ws.getUserData?.()?.tenant ?? null } catch { return }
			if (!isDemoTenant(tenant)) return
			trackedSockets.set(ws, tenant)
			const prev = localCounts.get(tenant) || 0
			localCounts.set(tenant, prev + 1)
			localIdleUntil.delete(tenant)
			if (prev === 0 && active && !stopped) announceOn(tenant)
		},

		close(ws) {
			if (!ws || typeof ws !== 'object') return
			const tenant = trackedSockets.get(ws)
			if (!tenant) return
			trackedSockets.delete(ws)
			const next = (localCounts.get(tenant) || 1) - 1
			if (next > 0) {
				localCounts.set(tenant, next)
				return
			}
			localCounts.delete(tenant)
			const until = now() + graceMs
			localIdleUntil.set(tenant, until)
			if (active && !stopped) announceIdle(tenant, until)
		},

		isActive(tenantId, writerTenantId = null, includeGrace = true) {
			if (!isDemoTenant(tenantId)) return false
			if (tenantId === writerTenantId) return true
			if (!active || !synced) return true
			if ((localCounts.get(tenantId) || 0) > 0) return true
			const t = now()
			if (hasLiveRemote(tenantId, t)) return true
			if (!includeGrace) return false
			const localUntil = localIdleUntil.get(tenantId) || 0
			if (localUntil > t) return true
			if (localUntil > 0) localIdleUntil.delete(tenantId)
			return hasIdleRemote(tenantId, t)
		},

		async start() {
			if (active) return
			active = true
			stopped = false
			synced = false
			try {
				sub = redis.duplicate()
				sub.on?.('error', () => { synced = false })
				sub.on?.('close', () => { synced = false })
				sub.on?.('end', () => { synced = false })
				sub.on?.('reconnecting', () => { synced = false })
				sub.on?.('ready', () => { void subscribeAndSync() })
				sub.on?.('message', onMessage)
				await subscribeAndSync()
			} catch {
				synced = false
			}
			if (heartbeatMs > 0 && !timer) {
				timer = setInterval(() => {
					if (!synced) {
						void subscribeAndSync()
						return
					}
					syncAll().catch(() => { synced = false })
				}, heartbeatMs)
				if (timer.unref) timer.unref()
			}
		},

		async stop() {
			const t = now()
			const redisNow = t + redisClockOffsetMs
			// Preserve reconnect grace across sibling replicas when a worker shuts
			// down while tenant sockets are still open or inside their grace window.
			/** @type {Array<{ tenant: string, remainingMs: number }>} */
			const shutdownState = DEMO_TENANTS.map((tenant) => {
				if ((localCounts.get(tenant) || 0) > 0) return { tenant, remainingMs: graceMs }
				const until = localIdleUntil.get(tenant) || 0
				return { tenant, remainingMs: until > t ? until - t : 0 }
			})
			stopped = true
			active = false
			synced = false
			if (timer) {
				clearInterval(timer)
				timer = null
			}
			const currentSub = sub
			sub = null
			if (currentSub) {
				try { currentSub.disconnect() } catch { /* best-effort teardown */ }
			}
			for (const map of remoteLive.values()) map.clear()
			for (const map of remoteIdleUntil.values()) map.clear()
			for (const map of remoteEventSeq.values()) map.clear()
			localCounts.clear()
			localIdleUntil.clear()
			try {
				const pipe = redis.redis.pipeline()
				for (const { tenant, remainingMs } of shutdownState) {
					if (remainingMs > 0) {
						pipe.hset(hashKey(tenant), instanceId, JSON.stringify({ mode: 'idle', until: redisNow + remainingMs }))
						pipe.expire(hashKey(tenant), hashTtlSec)
						pipe.publish(channel, JSON.stringify({ op: 'idle', tenant, id: instanceId, remainingMs }))
					} else {
						pipe.hdel(hashKey(tenant), instanceId)
						pipe.publish(channel, JSON.stringify({ op: 'off', tenant, id: instanceId }))
					}
				}
				await pipe.exec()
			} catch { /* best-effort teardown */ }
		},

		/** Exposed for unit tests exercising pipeline/pub-sub races. */
		_syncForTest: syncAll
	}
}

/** @type {{ isActive: (tenantId: string, writerTenantId?: string | null, includeGrace?: boolean) => boolean } | null} */
let activeScopeTracker = null

/**
 * Install or clear the process-wide tenant scope tracker. Returns the previous
 * tracker so tests can restore clean state.
 *
 * @param {{ isActive: (tenantId: string, writerTenantId?: string | null, includeGrace?: boolean) => boolean } | null} tracker
 */
export function setTenantScopeTracker(tracker) {
	const previous = activeScopeTracker
	activeScopeTracker = tracker
	return previous
}

/**
 * True when `tenantId` may have live (or within-grace) subscribers anywhere in
 * the cluster. Fails open when no tracker is active.
 *
 * @param {string} tenantId
 * @param {string | null} [writerTenantId]
 * @param {boolean} [includeGrace]
 */
export function isTenantScopeActive(tenantId, writerTenantId = null, includeGrace = true) {
	if (!isDemoTenant(tenantId)) return false
	if (tenantId === writerTenantId) return true
	return activeScopeTracker ? activeScopeTracker.isActive(tenantId, writerTenantId, includeGrace) : true
}

/**
 * Publish a shared gallery event once in the public scope and once in each
 * demo tenant's scope. Use this only for topics intentionally shared by the app.
 *
 * Every scope receives the event, also a tenant nobody is connected to: each
 * scope numbers its replayed events on its own, and a scope that missed one
 * would answer a later resume in that tenant as complete without it.
 *
 * The server publish helper reaches the public scope from a scoped handler
 * through the same cluster and replay routing as ordinary publication.
 *
 * @param {{ tenantId?: string | null, publish: (topic: string, event: string, data: any, options?: any) => any, tenant: (id: string) => { publish: (topic: string, event: string, data: any, options?: any) => any } }} ctx
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {any} [options]
 */
export function publishToEveryScope(ctx, topic, event, data, options) {
	if (ctx.tenantId == null) ctx.publish(topic, event, data, options)
	else publish(topic, event, data, options)
	for (const tenantId of DEMO_TENANTS) {
		if (tenantId === ctx.tenantId) ctx.publish(topic, event, data, options)
		else ctx.tenant(tenantId).publish(topic, event, data, options)
	}
}

/**
 * A CRUD update only applies to an existing row. Await all note mutations
 * in every replay log before releasing the board lock.
 * The ordinary ctx.publish call returns before replay storage finishes.
 * @param {any} ctx
 * @param {string} topic
 * @param {'created' | 'updated' | 'deleted' | 'refreshed' | 'arranged'} event
 * @param {any} note
 */
export async function publishNoteRow(ctx, topic, event, note) {
	// The ordered stream retains event data. Keep updates distinguishable
	// from inserts so an edit cannot surface a note outside the visible window.
	if (event === 'updated') note = { ...note, updated: true }
	const platform = ctx.platform
	if (!platform?.replay) {
		const failures = publishFinalToEveryScope(ctx, topic, event, note)
		if (failures.length) console.warn('[notes] committed row publication incomplete', { event, failures: failures.length })
		return
	}
	const topics = [topic, ...DEMO_TENANTS.map(tenant => `@t/${tenant}/${topic}`)]
	// The row is committed. A failed relay must neither skip another scope
	// nor invite the caller to repeat a successful insertion.
	const results = await Promise.allSettled(topics.map(async wire => platform.replay.publish(platform, wire, event, note)))
	const failures = results.filter(result => result.status === 'rejected')
	if (failures.length) console.warn('[notes] committed row publication incomplete', { event, failures: failures.length })
}

/**
 * Publish a shared non-replay event directly through `platform.publish` to
 * the public scope and each active demo tenant scope, for timers without a handler ctx.
 *
 * @param {{ publish: (topic: string, event: string, data: any, options?: any) => any }} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {any} [options]
 */
export async function publishPlatformToEveryScope(platform, topic, event, data, options) {
	const topics = [topic]
	for (const tenantId of DEMO_TENANTS) {
		if (isTenantScopeActive(tenantId, null, true)) topics.push(`@t/${tenantId}/${topic}`)
	}
	let firstError = null
	for (const wireTopic of topics) {
		try {
			await platform.publish(wireTopic, event, data, options)
		} catch (error) {
			firstError ??= error
		}
	}
	if (firstError) throw firstError
}

/**
 * Publish transient high-frequency frames without writing to any scope's replay
 * buffer. Every active scope (including the writer's own) receives an
 * unsequenced live frame directly via `ctx.platform.publish(..., { seq: false })`,
 * skipping empty tenant scopes immediately.
 *
 * @param {{ tenantId?: string | null, platform: { publish: (topic: string, event: string, data: any, options?: any) => any } }} ctx
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {any} [options]
 */
export function publishTransientToEveryScope(ctx, topic, event, data, options) {
	const transientOptions = options ? { ...options, seq: false } : TRANSIENT_OPTIONS
	ctx.platform.publish(topic, event, data, transientOptions)
	for (const tenantId of DEMO_TENANTS) {
		if (!isTenantScopeActive(tenantId, ctx.tenantId ?? null, false)) continue
		ctx.platform.publish(`@t/${tenantId}/${topic}`, event, data, transientOptions)
	}
}

/**
 * Publish a final position, attempting each scope at most once. Like
 * `publishToEveryScope`, it reaches tenants nobody is connected to, so their
 * replay sequence still counts the event. A failed scope does not stop the
 * other scopes or turn an already-committed write into an unhandled rejection.
 * Returns the failed scope ids for an operator warning.
 *
 * @param {{ tenantId?: string | null, publish: (topic: string, event: string, data: any, options?: any) => any, tenant: (id: string) => { publish: (topic: string, event: string, data: any, options?: any) => any } }} ctx
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {boolean} [includeWriter]
 * @returns {{ scope: string | null, error: any }[]}
 */
export function publishFinalToEveryScope(ctx, topic, event, data, includeWriter = true) {
	const failures = []
	const writerScope = ctx.tenantId ?? null
	for (const scope of [null, ...DEMO_TENANTS]) {
		if (!includeWriter && scope === writerScope) continue
		try {
			if (scope == null) {
				if (writerScope == null) ctx.publish(topic, event, data, undefined)
				else publish(topic, event, data, undefined)
			} else if (scope === writerScope) ctx.publish(topic, event, data, undefined)
			else ctx.tenant(scope).publish(topic, event, data, undefined)
		} catch (error) {
			failures.push({ scope, error })
		}
	}
	return failures
}
