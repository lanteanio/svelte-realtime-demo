/**
 * WebSocket lifecycle hooks.
 *
 * These functions run on the server whenever a WebSocket connection
 * is established, receives a message, subscribes to a topic, or closes.
 * Think of them as middleware for your WebSocket layer.
 *
 * The adapter calls them automatically - you just export the right names.
 */

import { registerDiagnosticSocket, reportSocketDiagnostic } from '$lib/server/socket-diagnostics'
import v8 from 'node:v8'
import path from 'node:path'
import os from 'node:os'
import { createMessage, LiveError, live, pushHooks, unsubscribe as realtimeUnsubscribe, configureCron, realtime, configureAlarm, configureForget, configureWebhooks } from 'svelte-realtime/server'
import { wirePublishRateMetrics, connectionMetricsHook } from 'svelte-adapter-uws-extensions/prometheus'
import { createForgetStore } from 'svelte-adapter-uws-extensions/forget-store'
import { isRedisAdmissionUnavailable, REDIS_BREAKER_RESET_MS, storageSnapshot } from '$lib/server/redis-breakers'
import {
	activateRedisInfrastructure,
	destroyRedisCoordinators,
	redisCoordinators,
	bus,
	limiter,
	sourceLimiter,
	highCeilingLimiter,
	highCeilingSourceLimiter,
	documentLimiter,
	documentSourceLimiter,
	documents,
	presence,
	galleryPresence,
	cursor,
	replay,
	registry,
	leader,
	redis
} from '$lib/server/redis'
import * as env from '$app/env/private'
import { metrics } from '$lib/server/metrics'
import { identifiedRpcBudgetKey, sourceAddressBucket } from '$lib/server/rpc-budget-key'
import { createSourceCapacity } from '$lib/server/ws-source-capacity'
import { warmTraceStorage } from '$lib/server/forget-trace-metrics'
import { PROTOCOL_VERSION } from '$lib/protocol-version'
import { activateTaskInfrastructure, destroyTaskInfrastructure, idempotencyStore, taskReceiptForget } from '$lib/server/tasks'
import { chatIdempotency, checkoutIdempotency, flashIdempotency, offlineIdempotency } from '$lib/server/demo-idempotency'
import { forgetDraftIdempotency } from '$lib/server/forget-demo'
import { startLocalHealthServer, stopLocalHealthServer } from '$lib/server/local-health'
import { markDraining, wireDrainSignals } from '$lib/server/readiness'
import { isAuthorizedAdminBearer } from '$lib/server/scrape-auth'
import { redactClientIp, sanitizeLogValue } from '$lib/server/log-sanitize'
import { lookupSession, attachPeerSource, createAnonymousSocket, tryParseLegacyJsonCookie, sessionRevocation } from '$lib/server/identity-session'
import { attachSession, sessionOf } from '$lib/server/session-revocation'
import { createSessionRenewal } from '$lib/server/session-renewal'
import { evaluateUpgradeOrigin, upgradeOriginPolicy } from '$lib/server/origin-policy'
import { documentBudgetKey, documentPage } from '$lib/server/document-limits'
import { DOCUMENT_FEEDBACK } from '$lib/document-feedback'
import { isHighCeilingBoardRpc, isPerFrameRpc } from '$lib/server/rpc-limits'
import { createSnapshotLimiter } from '$lib/server/snapshot-limiter'
import { isBoardDataTopic, usesExplicitBoardPresenceLifecycle } from '$lib/server/board-presence'
import { requireSubscribeHooks, topicDenial } from '$lib/server/subscribe-hooks'
import { createTenantScopeTracker, setTenantScopeTracker } from '$lib/server/tenants'
import { observeBoardNoteDelivery } from '$lib/server/note-snapshot-cache'
import { onClose as chaosOnClose } from '$lib/server/chaos-state'
import { createChatRooms } from '$lib/server/chat-rooms'
import { startChatRoomRenewal } from '$lib/server/chat-membership'
import { armPressureTicker } from '$lib/server/pressure-ticker'
import { aggregateGenerations } from '$lib/server/aggregate-generations'
// Side-effect import: eagerly loads every demo with a purge surface at boot.
// The purge crons themselves register via the codegen because the module
// lives under src/live/. See src/live/_purge.js.
import '$live/_purge'

// SIGUSR2 heap-snapshot trigger. `kill -SIGUSR2 <pid>` on the host writes
// a `heap-<timestamp>-<pid>.heapsnapshot` file under HEAP_SNAPSHOT_DIR
// (default os.tmpdir()). Load it in Chrome DevTools -> Memory tab to see
// top retainers. Configurable so containers whose CWD is owned by root can
// point the dump at a writable directory (e.g. /tmp) without sed-patching
// the build at runtime.
const HEAP_SNAPSHOT_DIR = process.env.HEAP_SNAPSHOT_DIR || os.tmpdir()
process.on('SIGUSR2', () => {
	const file = path.join(HEAP_SNAPSHOT_DIR, `heap-${Date.now()}-${process.pid}.heapsnapshot`)
	try {
		v8.writeHeapSnapshot(file)
		console.log(`[heap-dump] wrote ${file} pid=${process.pid} rss=${Math.round(process.memoryUsage.rss() / 1024 / 1024)}MB`)
	} catch (err) {
		console.error(`[heap-dump] failed pid=${process.pid} dir=${HEAP_SNAPSHOT_DIR}`, err)
	}
})

let stopPressureTicker = () => {}
let stopChatRoomRenewal = () => {}
const tenantScopeTracker = createTenantScopeTracker({ redis })

/**
 * Attach rejection reporting only when a hook returns a thenable, keeping
 * synchronous cursor/presence frames free of wrapper closures.
 */
function observeAsync(label, result, ws) {
	if (result && typeof result.then === 'function') {
		result.catch((error) => reportSocketDiagnostic(label, ws, error))
	}
}

const sessionRenewal = createSessionRenewal({
	lookup: lookupSession,
	intervalMs: import.meta.env.DEMO_LOCAL_SESSION_RENEWAL && process.env.SRD_LOCAL_E2E_SESSION_RENEWAL === '1'
		? 5_000
		: undefined,
	expire(ws) {
		// Let an in-flight erasure send its reply and its own terminal close.
		bestEffort('expired identity close', () => {
			if (!sessionRevocation.refuses(ws)) ws.end(1012, 'session_expired')
		}, ws)
	}
})

/**
 * Run an extension hook from an adapter hook that is synchronous. Hooks that
 * complete synchronously (the cursor/presence message hot path at 125Hz) stay
 * allocation-free; the Promise wrapper and .catch are attached only when a hook
 * actually returns a thenable, so a real async rejection is still observed.
 */
function bestEffort(label, operation, ws) {
	try {
		const result = operation()
		if (result && typeof result.then === 'function') {
			result.catch((error) => reportSocketDiagnostic(label, ws, error))
		}
	} catch (error) {
		reportSocketDiagnostic(label, ws, error)
	}
}

async function awaitBestEffort(label, operation) {
	try {
		return await operation()
	} catch (error) {
		reportSocketDiagnostic(label, null, error)
	}
}

/**
 * Message-tier admission control. Pairs with the handshake-tier
 * upgradeAdmission in kit.config.js.
 *
 * background: cursor moves and note drag shed under any pressure
 * signal (memory, publish-rate, subscriber-ratio). Optional UX,
 * sacrificed first to keep critical paths responsive.
 *
 * critical: note CRUD, board CRUD, settings, arrangement actions only
 * shed under MEMORY pressure. Publish-rate spikes (cursor storms) do
 * not stop a user from saving an edit.
 *
 * Handlers opt in via `if (ctx.shed('background')) throw new
 * LiveError('OVERLOADED', '...')`. Handlers without a shed check run
 * unguarded, which is the right default for non-degradable operations.
 */
live.admission({
	classes: {
		background: ['MEMORY', 'PUBLISH_RATE', 'SUBSCRIBERS'],
		critical: ['MEMORY']
	}
})

/**
 * Configure server-initiated push (`live.push({ userId }, ...)`).
 *
 * - identify: maps a WebSocket to its userId so realtime's local push
 *   registry (populated by pushHooks.open/close below) can route
 *   same-instance pushes via platform.request without any Redis hop.
 * - remoteRegistry: when the userId isn't on this instance, fall through
 *   to `registry.request(userId, ...)` - the extensions cluster
 *   transport. Single-instance dev sees no behavior change because the
 *   local registry hit short-circuits first.
 *
 * Showcased in /demos/notifications. The cluster path is hard to demo
 * locally (one instance) but the wiring is identical to production.
 */
live.configurePush({
	identify: (ws) => ws.getUserData()?.id,
	remoteRegistry: registry
})

/**
 * Refusals issued by the upgrade hook below, labelled by policy reason.
 * Because kit.config.js deliberately leaves `websocket.metrics` unset
 * (passing a module path bundles a second registry copy), adapter-level
 * refusals before the hook runs (foreign Origin 403, per-address upgrade
 * rate 429, connection/concurrency capacity 503) do NOT reach /metrics;
 * WS_DEBUG=1 logs adapter refusals and connection activity. Refusal spans
 * require tracing. The application records upgrade refusals and the separate
 * source-limit closures issued during open.
 */
const upgradeRefusals = metrics.counter(
	'ws_upgrade_refused_total',
	'WebSocket upgrades refused by the application upgrade hook',
	['reason']
)
const sourceCapacity = createSourceCapacity(import.meta.env.DEMO_WS_SOURCE_CONNECTIONS)
const sourceCapacityRefusal = Symbol('source capacity refusal')
const sourceOpenRefusals = metrics.counter(
	'ws_source_open_refused_total',
	'WebSockets closed at open because the source connection limit was reached'
)

/**
 * Called when a client wants to upgrade from HTTP to WebSocket.
 * Whatever this function returns becomes `ws.getUserData()` for the
 * lifetime of that connection. We attach the user's identity (looked up
 * from the session store keyed by the cookie's session-id).
 *
 * In the normal flow a session exists from the page-load HTTP visit, so
 * this hook just reads it from Redis. The legacy / fresh-connection
 * fallback mints a connection-local identity so WS connections that race past
 * the HTTP cookie-set (unusual, but possible for direct wss:// clients)
 * still get a usable identity.
 *
 * `org` is optional. When set, must be one of the demo's two
 * organizations (`acme` or `globex`); used by /demos/denials to gate
 * access to org-scoped audit-log streams. Unset is treated as "no org"
 * and denies every audit:* subscribe.
 *
 * Admission runs before any of that. A handshake that carries an `Origin`
 * has already been matched against the deployment's canonical origin by the
 * adapter and refused with a 403 if it did not match, so the only decision
 * left here is the Origin-less handshake - see `$lib/server/origin-policy` for
 * why that one lands on the application. Returning `false` refuses the
 * upgrade; the adapter answers it with a 401 (it reserves 403 for its own
 * origin comparison). See `$lib/server/origin-policy`.
 */
export async function upgrade({ headers, cookies, remoteAddress }) {
	const admission = evaluateUpgradeOrigin(headers?.origin, upgradeOriginPolicy(env))
	if (!admission.allowed) {
		upgradeRefusals.inc({ reason: admission.reason })
		// Source address is recorded here and deliberately not turned into a
		// metric label: it is unbounded, and a per-address time series would
		// retain far more than a refusal count needs.
		console.warn(
			`[ws-upgrade] refused reason=${sanitizeLogValue(admission.reason)}` +
			` origin=${sanitizeLogValue(headers?.origin)} ip=${redactClientIp(remoteAddress)}`
		)
		return false
	}
	if (!sourceCapacity.available(sourceAddressBucket(remoteAddress, env))) {
		// Browsers cannot read an upgrade HTTP error. Finish the handshake
		// only to send the close reason, without reading identity storage.
		return { [sourceCapacityRefusal]: true }
	}

	const raw = cookies.identity

	// Fast path: session exists in Redis. The socket keeps which session it
	// was read from, so revoking this identity can delete that session.
	try {
		const existing = await lookupSession(raw)
		if (existing) return await attachPeerSource(attachSession(existing, raw), remoteAddress)
	} catch {
		// A temporary read failure does not establish that the cookie expired.
		upgradeRefusals.inc({ reason: 'session_unavailable' })
		return false
	}

	// An upgrade cannot issue a cookie. Keep fresh identities on this socket;
	// only HTTP creates persistent sessions. Legacy values are profile hints.
	const legacy = tryParseLegacyJsonCookie(raw)
	return createAnonymousSocket(legacy, remoteAddress)
}

/**
 * Boot-time one-shot setup.
 *
 * Fires once per worker after the listen socket is bound and BEFORE
 * any upgrade / open / message hook can run. The deterministic place
 * to capture a `platform` reference for any code that needs it at
 * boot rather than on first connect.
 *
 * What lives here:
 * - `bus.activate(platform)` - the Redis pub/sub subscriber needs the
 *   platform to fan inbound cluster messages out to local subscribers.
 * - `realtimeConfig.init({ platform })` - arms the adapter's strict
 *   wire-subscribe authorization (boot fails when the adapter cannot
 *   confirm it), captures the platform for realtime's cron tick and
 *   installs the derived watchers.
 * - `wirePublishRateMetrics(...)` - one-shot gauge registration
 *   against the worker-local `platform.pressure` snapshot.
 * - `configureCron({ leader })` - gates the cron tick on the
 *   Redis-backed leader-election primitive so cron schedules fire
 *   ONCE across the cluster instead of N times across N workers.
 *   Single-instance dev: this worker is always the leader.
 *
 * Per-worker in cluster mode (CLUSTER_MODE=reuseport on Linux,
 * acceptor on macOS/Windows). N workers = N init calls; that's why
 * the leader-election layer matters for cron singleton semantics.
 *
 * Async-allowed; throwing here rejects boot and crashes the worker
 * (loud failure surfaces as an unhandled rejection). All the work
 * here is sync today, but `init` is awaited by the adapter so this
 * shape is forward-compatible.
 */
export async function init({ platform }) {
	wireDrainSignals()
	disposedAfterDrain = false
	if (!import.meta.env?.DEV) {
		process.off('sveltekit:shutdown', disposeAfterDrain)
		process.on('sveltekit:shutdown', disposeAfterDrain)
	}
	// A jobs schema difference leaves only the jobs demo unavailable; it never
	// rejects boot.
	await activateTaskInfrastructure()
	activateRedisInfrastructure()
	// Revocation decides whether an identity whose erasure the gallery
	// cannot rule out from its rotation history is still live.
	await awaitBestEffort('gallery presence start', () => galleryPresence.start(platform, {
		refuses: (ws) => sessionRevocation.refuses(ws)
	}))
	await startLocalHealthServer()
	// Stash the replay extension on the source platform so realtime's
	// auto-replay routing (svelte-realtime next.21) can find the buffer
	// on every wrapped seam. `bus.wrap()` (extensions next.15) forwards
	// `.replay` via a live getter, so any per-tick / per-message
	// re-wrap also sees it.
	platform.replay = replay
	// Stash the raw ioredis client so realtime's `live.room({ presence })`
	// uses its Redis-backed cluster-shared roster path instead of the
	// per-process _presenceRef Map. Without this, a room's "Online" list
	// only shows users on the same replica as the viewer; with it, the
	// roster is HGETALL-aggregated across replicas via a shared HASH
	// (`__live-presence:{topic}`).
	platform.redis = redis.redis
	// 0.6 cluster coordinators. Attached before bus.activate so every
	// bus.wrap-ed seam forwards them from the first wrapped publish:
	// - crdt: live.doc/map/array convergence + single-writer snapshots
	// - smooth: single-owner tick authority for live.smooth topics
	// - topicBroadcast: cluster-wide live.push/notify({ topic }) fan-out
	const { crdt, smooth, topicBroadcast, alarmStore, webhookControls } = redisCoordinators()
	platform.crdt = documents.coordinate(crdt)
	documents.start()
	platform.smooth = smooth
	platform.topicBroadcast = topicBroadcast
	observeBoardNoteDelivery(platform)
	await awaitBestEffort('Redis bus activation', () => bus.activate(platform))
	// Durable one-shot timers (live.alarm): the Redis store survives worker
	// restarts; generation-fenced claims coordinate precise timers and the
	// leader's recovery poll, retaining failed executions for explicit retry.
	configureAlarm({ store: alarmStore, leader: () => leader.isLeader() })
	// Right to erasure (live.forget): compose every wired store that can
	// purge per-user rows. Entries without purgeUser (e.g. idempotency
	// before Postgres activation) are skipped by the composer; the DLQ
	// stamps data.userId at capture via its forgetUserId extractor.
	// The second argument hands the composer the same Redis client the
	// app stashes on platform.redis, so purgeUser also evicts the user
	// from the cluster-wide room-owner hashes and presence rosters and
	// reports each owner succession - which realtime (next.89+) then
	// announces on the affected rooms' :owner streams.
	warmTraceStorage()
	configureForget({
		store: createForgetStore({
			registry,
			presence,
			galleryPresence,
			cursor,
			rateLimit: limiter,
			rpcRateLimit: {
				async purgeUser(tenant, user) {
					const key = identifiedRpcBudgetKey(user)
					const calls = await limiter.purgeUser(tenant, key)
					return calls + await documentLimiter.purgeUser(null, documentBudgetKey(key))
				}
			},
			replay,
			idempotency: idempotencyStore(),
			jobReceipts: taskReceiptForget,
			forgetDraftIdempotency,
			chatIdempotency,
			checkoutIdempotency,
			flashIdempotency,
			offlineIdempotency,
			deadLetter: webhookControls.deadLetter
		}, { redis: redis.redis }),
		platform
	})
	// Outbound-webhook plane: fleet-shared retry budget + endpoint breaker
	// + the durable DLQ the admin plane (and /demos/outbound-webhooks)
	// inspects and replays.
	// Revoking an identity closes its sockets on every replica; each one
	// follows the revocation stream from here on.
	sessionRevocation.start()
	sessionRenewal.start()
	configureWebhooks({
		budget: webhookControls.budget,
		breaker: webhookControls.breaker,
		deadLetter: webhookControls.deadLetter
	})
	// Capture a complete cluster wrapper before the reactive layer replaces
	// platform.publish. The reactive surrogate cannot reconstruct production
	// adapter methods that are non-enumerable; the pressure topic has no
	// derived watchers, so publishing through this direct bus seam is correct.
	const pressurePlatform = bus.wrap(platform)

	// Tune the dev-mode warnings to match the demo gallery's
	// intentional shapes. `/demos/pressure` purposefully bursts at
	// ~3.3K events/sec for 1.5s to drive PUBLISH_RATE shedding;
	// raise the publish-rate warning threshold above that so the
	// rate warning only surfaces on genuinely surprising bursts.
	// Suppress silent-topic warnings on the two demo topics that
	// are subscribed continuously but only publish on user action
	// (`boards`) or via a self-arming ticker that may briefly idle
	// (`demos:pressure:tick`).
	live.publishRateWarning({ threshold: 10000 })
	live.silentTopicWarning({ suppress: ['boards', 'demos:pressure:tick', 'gallery:online', 'gallery:boards', 'gallery:recipients'] })
	// Arms strict wire-subscribe authorization before any socket opens,
	// captures this platform for cron ticks, and wraps platform.publish +
	// publishBatched so live.derived / live.aggregate / live.effect watchers
	// fire on source-topic publishes from boot on. Cron-driven publishes that
	// fire before the first WS connection (e.g. /demos/topk's firehose) reach
	// the aggregate watcher.
	realtimeConfig.init({ platform })
	setTenantScopeTracker(tenantScopeTracker)
	await awaitBestEffort('tenant scope tracker start', () => tenantScopeTracker.start())
	wirePublishRateMetrics(platform, metrics, { topN: 20 })
	// `bus` gives cron ticks cluster-wide fan-out. The cron tick wraps
	// _cronPlatform with bus.wrap on each fire; bus.wrap forwards
	// `.replay` (since extensions next.15) so the framework's
	// auto-replay routing finds the buffer on the wrapped seam too.
	configureCron({ leader: () => leader.isLeader(), bus })
	// /demos/pressure has a 500ms snapshot publisher that must be armed
	// at boot rather than on first subscribe. The leader gate inside the
	// timer body means only the cluster leader actually publishes a
	// snapshot per tick -- but the gate can only fire on a worker whose
	// ticker is already running, which requires arming all workers at
	// boot. Armed only on subscribe, a leader that no subscribe had
	// landed on would never publish a snapshot, and every subscriber's
	// loader would return null forever.
	stopChatRoomRenewal()
	stopChatRoomRenewal = startChatRoomRenewal(createChatRooms(redis.redis), platform)
	stopPressureTicker = armPressureTicker(pressurePlatform)
}

let disposedAfterDrain = false

/**
 * Post-drain coordinator teardown, registered on `sveltekit:shutdown` in
 * `init()`. Runs AFTER WS 1001 close hooks and HTTP request drain complete so
 * `presence.hooks.close`, `cursor.hooks.close`, `registry.hooks.close`,
 * `galleryPresence.close`, `documents.close`, and `tenantScopeTracker.close`
 * still see live coordinators during disconnect.
 */
async function disposeAfterDrain() {
	process.off('sveltekit:shutdown', disposeAfterDrain)
	if (disposedAfterDrain) return
	disposedAfterDrain = true
	sessionRenewal.stop()
	documents.stop()
	setTenantScopeTracker(null)
	await Promise.allSettled([
		tenantScopeTracker.stop(),
		sessionRevocation.stop(),
		galleryPresence.stop(),
		aggregateGenerations.destroy(),
		presence.destroy(),
		cursor.destroy(),
		registry.destroy(),
		bus.deactivate(),
		destroyRedisCoordinators(),
		stopLocalHealthServer()
	])
}

/**
 * Teardown one-shot (pre-drain phase).
 *
 * Fires once per worker before the listen socket closes and before
 * existing connections are kicked. Stops background work and task pollers
 * immediately (before `db.js` closes the PostgreSQL pool on
 * `sveltekit:shutdown`), while keeping per-socket coordinators alive until
 * `sveltekit:shutdown` in production so WS 1001 close hooks and draining HTTP
 * requests finish cleanly. In Vite dev / direct shutdown calls without a
 * production shutdown reason, disposes coordinators immediately to avoid
 * leaking timers or listeners across HMR reloads.
 *
 * - `realtimeConfig.shutdown(ctx)` - refuses new RPC and cron work with
 *   UNAVAILABLE and waits up to 5s for the work in flight, before the
 *   stores that work may still use are closed.
 * - `destroyTaskInfrastructure()` - drops task/idempotency timers before
 *   draining and before `db.js`'s `sveltekit:shutdown` closes the PG pool.
 * - `leader.stop()` - best-effort releases the Redis lease via
 *   compare-and-delete so a sibling worker can take over within
 *   `renewMs` (10s) instead of waiting for the full `leaseMs` (30s).
 */
export async function shutdown(ctx) {
	markDraining()
	await awaitBestEffort('realtime drain', () => realtimeConfig.shutdown(ctx))
	// Drop task/idempotency timers before draining and before db.js closes PG.
	destroyTaskInfrastructure()
	stopChatRoomRenewal()
	stopChatRoomRenewal = () => {}
	stopPressureTicker()
	stopPressureTicker = () => {}
	await Promise.allSettled([leader.stop()])
	if (import.meta.env?.DEV || !ctx?.reason) {
		await disposeAfterDrain()
	}
}

/**
 * Called once when the WebSocket connection is fully open.
 * Per-connection setup only - one-shot worker setup lives in `init`
 * above.
 */
export function open(ws, ctx) {
	// An async identity lookup can finish after another socket has opened.
	// Acquire here before the socket joins any application memberships.
	const data = ws.getUserData()
	if (data[sourceCapacityRefusal] || !sourceCapacity.open(ws, sourceAddressBucket(data.remoteAddress, env))) {
		sourceOpenRefusals.inc()
		ws.end(1013, 'network_connection_limit')
		return
	}
	// A socket whose identity was revoked while it was being upgraded is
	// closed here and joins nothing.
	if (!sessionRevocation.track(ws)) return
	sessionRenewal.track(sessionOf(data), ws)
	tenantScopeTracker.open(ws)
	const { platform } = ctx
	registerDiagnosticSocket(ws, platform)
	// Put the connection into the pub/sub bus's `systemChannel`
	// subscriber set via `platform.subscribe` (which bypasses the
	// wire-level `__`-deny gate). Without this, the bus publishes
	// degraded / recovered events into an empty set and the layout
	// never receives the storage notices. Required
	// as of `svelte-adapter-uws-extensions@0.5.0-next.13`.
	bestEffort('Redis bus open hook', () => bus.hooks.open(ws, ctx), ws)
	ws.send(storageSnapshot())
	bestEffort('gallery presence open hook', () => galleryPresence.open(ws), ws)
	// Register the connection in realtime's local push registry (so
	// live.push routes via platform.request) and in the cluster registry
	// (so cross-instance pushes find this user via Redis).
	realtimeConfig.open(ws, ctx)
	bestEffort('connection registry open hook', () => registry.hooks.open(ws, ctx), ws)
}

/**
 * Topic denial gate. Returns a denial reason string, or null if allowed.
 *
 * Two surfaces use it today:
 *
 * - /demos/chat: one members-only room (`private`) is denied
 *   unconditionally. Banner appears via the per-stream `error`
 *   Readable.
 * - /demos/denials: org-scoped `audit:{orgSlug}` streams. The user's
 *   identity (set in upgrade) carries `org`; subscribes to a different
 *   org return FORBIDDEN. Surfaces both on the per-stream error AND on
 *   the adapter's top-level `denials` Readable, which the page renders
 *   as a recent-denials list.
 *
 * Both checks are pure topic + ws.userData lookups, no I/O. They live in
 * `topicDenial`, which chat's sendMessage and denials' appendEntry also
 * ask before writing, so a write and a read of the same topic cannot
 * disagree.
 *
 * The checks see the logical topic. The gates below run inside the
 * subscribe hooks realtime() returns, which refuse any topic outside the
 * connection's own tenant first and then pass the topic as handlers name
 * it, with the subscribed wire topic on `ctx.wireTopic`
 * (`ctx.wireTopics[i]` in a batch).
 */
function denialFor(topic, ws) {
	if (sessionRevocation.refuses(ws)) return 'UNAUTHENTICATED'
	return topicDenial(topic, ws?.getUserData())
}

/**
 * Join the presence and cursor plugins for an allowed subscribe, so they
 * track who's watching what and send cursor snapshots to new joiners.
 * They key rosters and snapshots by topic, so they get the wire topic: a
 * connection with a tenant joins `@t/<tenant>/<topic>`, its tenant's own.
 */
function joinPlugins(ws, wireTopic, ctx, label) {
	// Managed board streams own participant and observer roles, including the
	// shared board topic they explicitly grant. Checking that grant
	// must not delegate to a plugin subscribe hook and turn an observer into a
	// participant. Board data streams carry notes, settings and activity.
	// Joining them as well would repeat each roster heartbeat four times.
	if (usesExplicitBoardPresenceLifecycle(wireTopic) || isBoardDataTopic(wireTopic)) return
	// The board index and gallery streams carry projections. Joining a
	// presence or cursor plugin here would send a roster to every reader.
	if (/(?:^|\/)(?:boards|gallery:(?:online|boards|recipients))$/.test(wireTopic)) return
	bestEffort(`presence ${label} hook`, () => presence.hooks.subscribe(ws, wireTopic, ctx), ws)
	bestEffort(`cursor ${label} hook`, () => cursor.hooks.subscribe(ws, wireTopic, ctx), ws)
}

/**
 * Gate for a solo subscribe. Multi-topic subscribes (initial mount,
 * reconnect resume) arrive as one wire frame at `subscribeBatchGate`.
 *
 * Returning a string denies the subscribe with that reason; return
 * undefined to allow.
 */
function subscribeGate(ws, topic, ctx) {
	const reason = denialFor(topic, ws)
	if (reason) return reason
	joinPlugins(ws, ctx.wireTopic, ctx, 'subscribe')
}

/**
 * Gate for one subscribe-batch wire frame. Microtask-batched initial
 * mounts coalesce N subscribes into one frame, so a board page that
 * subscribes to notes / settings / activity / presence / cursor topics
 * runs this once instead of the solo gate five times.
 *
 * Returning a record of `{ topic: reason }` denies those topics with a
 * structured reason the client renders via the `denials` store. Returning
 * undefined or {} allows everything.
 */
function subscribeBatchGate(ws, topics, ctx) {
	let denials
	for (let i = 0; i < topics.length; i++) {
		const reason = denialFor(topics[i], ws)
		if (reason) {
			(denials ??= {})[topics[i]] = reason
			continue
		}
		joinPlugins(ws, ctx.wireTopics[i], ctx, 'batch-subscribe')
	}
	return denials
}

/**
 * Called when a client's topic reference count reaches zero.
 * This fires in real time (the moment the client drops a topic),
 * not only at socket close. We clean up presence and cursor state
 * for just that topic so departed users disappear immediately.
 */
export function unsubscribe(ws, topic, ctx) {
	// The app owns this adapter hook, so it must explicitly chain realtime's
	// managed-topic drain (room presence, enumeration, and owner succession).
	// Extension presence cleanup is separate and remains topic-specific below.
	bestEffort('realtime unsubscribe hook', () => realtimeUnsubscribe(ws, topic, ctx), ws)
	if (usesExplicitBoardPresenceLifecycle(topic) || isBoardDataTopic(topic)) return
	bestEffort('presence unsubscribe hook', () => presence.hooks.unsubscribe(ws, topic, ctx), ws)
}

/**
 * Called when the WebSocket closes (tab closed, network drop, etc).
 * Clean up: remove from all remaining presence channels and delete
 * cursor state. The unsubscribe hook already handled any topics the
 * client explicitly dropped before disconnect, so close only handles
 * whatever is still active.
 *
 * Wrapped in connectionMetricsHook so per-connection histograms
 * (duration, messages, bytes) and the close-code counter emit on every
 * close. The user-supplied close runs first; metrics observation runs
 * after, so a throw in the user close still misses metrics for that
 * connection (acceptable - a thrown close is an exceptional path).
 */
export const close = connectionMetricsHook(metrics, (ws, ctx) => {
	// Open acquires its permit before adding memberships or tracking the
	// session. A socket refused before that point has nothing to tear down.
	if (!sourceCapacity.close(ws)) return
	tenantScopeTracker.close(ws)
	documents.close(ws)
	bestEffort('gallery presence close hook', () => galleryPresence.close(ws), ws)
	sessionRenewal.untrack(sessionOf(ws.getUserData()), ws)
	sessionRevocation.untrack(ws)
	bestEffort('presence close hook', () => presence.hooks.close(ws, ctx), ws)
	bestEffort('cursor close hook', () => cursor.hooks.close(ws, ctx), ws)
	// Pass ctx so pushHooks.close routes through the realtime close
	// that drains stream-subscription bookkeeping (silent-topic
	// watchdogs, _topicWsCounts, __onUnsubscribe callbacks). Without
	// the second arg, the compatibility branch keeps it
	// push-only and the silent-topic watchdog never disarms when test
	// pages close, producing 30s-delayed warning floods.
	pushHooks.close(ws, ctx)
	bestEffort('connection registry close hook', () => registry.hooks.close(ws, ctx), ws)
	// Per-demo cleanup that needs WS context (most demos use Redis
	// for state and don't need a close hook; chaos.js keeps a
	// per-user state Map in-process that would orphan on disconnect).
	chaosOnClose(ws)
})

// Which RPCs carry per-frame transport, and so must not be charged to the
// abuse budget, lives in $lib/server/rpc-limits - matched by family rather
// than by a list of paths. See that module for why the line is drawn there.

/**
 * The message handler processes all incoming RPC calls from clients.
 * Before each RPC executes, we check the rate limit (unless it's a
 * throttled RPC like cursor movement).
 *
 * Every 10 seconds, including stream subscribes, allow 100 calls per
 * visitor and 3,840 per network address across replicas. If exceeded,
 * the client gets a RATE_LIMITED error with a countdown.
 */
export const message = createMessage({
	// No `platform` callback: svelte-realtime 0.5.7 owns cluster routing
	// at every publish seam via the process-wide bus that
	// `configureCron({ bus })` set above. The framework installs a
	// single idempotent wrap (`_ensureWrap`) and there is exactly one
	// `bus.wrap(...)` call inside the framework, so RPC ctx.publish
	// relays via one path. A manual `(p) => bus.wrap(p)` here would
	// stack on top of that inner wrap and double-relay every publish
	// (the 0.5.6 audit / notifications counted 2x in /demos/effect on a
	// two-replica deploy).
	async beforeExecute(ws, rpcPath, args) {
		// A socket whose identity was revoked stays open only to answer the
		// call that revoked it.
		if (sessionRevocation.refuses(ws, rpcPath)) throw new LiveError('UNAUTHENTICATED', 'Session ended')
		const document = documentPage(rpcPath)
		const generation = typeof args?.[0] === 'string' && args[0].length <= 36 ? args[0] : null
		const mount = args?.[2]
		if (document && rpcPath.endsWith('/close')) documents.release(ws, document, generation, args?.[1])
		if (document && rpcPath.endsWith('/sync') && Number.isInteger(mount)) {
			// Bind notices in receive order, before either limiter awaits Redis.
			ws.send(JSON.stringify({ topic: DOCUMENT_FEEDBACK, event: 'mount', data: { document, generation, mount } }))
		}
		const update = args?.[1]
		if (document && rpcPath.endsWith('/update') && (Array.isArray(update) || update instanceof Uint8Array) && update.length) {
			// A volatile write has no ordinary RPC reply. Send the refusing
			// socket a direct reset notice before stopping the handler. No
			// document state is applied, persisted or relayed on this path.
			let decision
			try {
				decision = await documentLimiter.consume(ws, update.length)
				if (decision.allowed) decision = await documentSourceLimiter.consume(ws, update.length)
			} catch {
				decision = { allowed: false, resetMs: REDIS_BREAKER_RESET_MS, unavailable: true }
			}
			if (!decision.allowed) {
				const retryAfter = decision.resetMs
				const message = decision.unavailable ? 'Editing is temporarily unavailable.' : 'Editing too quickly.'
				ws.send(JSON.stringify({ topic: DOCUMENT_FEEDBACK, event: 'refused', data: { document, generation, mount: Number.isInteger(mount) ? mount : null, message, retryAfter } }))
				throw new LiveError(decision.unavailable ? 'SERVICE_UNAVAILABLE' : 'RATE_LIMITED', message, { retryAfter })
			}
			return
		}
		if (isHighCeilingBoardRpc(rpcPath)) {
			try {
				const { allowed, resetMs } = await highCeilingLimiter.consume(ws)
				if (!allowed) throw new LiveError('RATE_LIMITED', `Retry in ${Math.ceil(resetMs / 1000)}s`, { retryAfter: resetMs })
				const source = await highCeilingSourceLimiter.consume(ws)
				if (!source.allowed) throw new LiveError('RATE_LIMITED', `Your network address has reached its shared request limit. Retry in ${Math.ceil(source.resetMs / 1000)}s.`, { retryAfter: source.resetMs })
			} catch (error) {
				if (isRedisAdmissionUnavailable(error)) {
					throw new LiveError('SERVICE_UNAVAILABLE', 'Request admission is temporarily unavailable.', { retryAfter: REDIS_BREAKER_RESET_MS })
				}
				throw error
			}
			return
		}
		if (isPerFrameRpc(rpcPath)) return
		try {
			const { allowed, resetMs } = await limiter.consume(ws)
			if (!allowed) throw new LiveError('RATE_LIMITED', `Retry in ${Math.ceil(resetMs / 1000)}s`, { retryAfter: resetMs })
			const source = await sourceLimiter.consume(ws)
			if (!source.allowed) throw new LiveError('RATE_LIMITED', `Your network address has reached its shared request limit. Retry in ${Math.ceil(source.resetMs / 1000)}s.`, { retryAfter: source.resetMs })
			if (document && rpcPath.endsWith('/sync')) await documents.sync(ws, document, generation, mount)
		} catch (error) {
			if (isRedisAdmissionUnavailable(error)) {
				throw new LiveError('SERVICE_UNAVAILABLE', 'Request admission is temporarily unavailable.', { retryAfter: REDIS_BREAKER_RESET_MS })
			}
			throw error
		}
	},
	// Catch wire frames that don't match the RPC shape and route them to
	// the extension plugins that own them. Today:
	//
	//   {type:'cursor', topic, data}        -> cursor.hooks.message
	//     Adapter's `move(topic, data)` helper sends this on every cursor
	//     update. Bypasses the realtime RPC pipeline entirely for the
	//     cursor hot path -- no RPC id allocation, no pending-promise map
	//     entry, no timeout timer, no devtools/dedup.
	//
	//   {type:'presence-snapshot', topic}   -> presence.hooks.message
	//     Adapter's presence client sends this on every status==='open'
	//     (initial connect + reconnect). The handler re-emits
	//     `presence_state` to the requesting ws so board-scoped presence
	//     does not stay stale across reconnects.
	//
	// createMessage's onUnhandled gets the raw ArrayBuffer (same shape
	// handleRpc expects), so we parse here before switching directly on
	// `parsed.type`. Non-JSON / non-object frames are dropped silently, and
	// cursor frames dispatch directly without allocating closures or invoking
	// presence hooks.
	onUnhandled(ws, data, platform) {
		if (sessionRevocation.refuses(ws)) return
		if (!(data instanceof ArrayBuffer) || data.byteLength < 2) return
		let parsed
		try { parsed = JSON.parse(_unhandledDecoder.decode(data)) } catch { return }
		if (!parsed || typeof parsed !== 'object') return
		const type = parsed.type
		if (typeof type !== 'string') {
			reportSocketDiagnostic('extension message', ws, null, true)
			return
		}
		switch (type) {
			case 'cursor':
			case 'cursor-viewport':
				_cursorMsgCtx.data = parsed
				_cursorMsgCtx.platform = platform
				try {
					observeAsync('cursor message hook', cursor.hooks.message(ws, _cursorMsgCtx), ws)
				} catch (error) {
					reportSocketDiagnostic('cursor message hook', ws, error)
				} finally {
					_cursorMsgCtx.data = null
					_cursorMsgCtx.platform = null
				}
				return
			case 'cursor-snapshot':
				if (typeof parsed.topic === 'string' && snapshotLimiter.allow(ws, 'cursor-snapshot', parsed.topic)) {
					try {
						observeAsync('cursor snapshot hook', cursor.snapshot(ws, parsed.topic, platform), ws)
					} catch (error) {
						reportSocketDiagnostic('cursor snapshot hook', ws, error)
					}
				}
				return
			case 'presence-snapshot':
				if (typeof parsed.topic === 'string' && snapshotLimiter.allow(ws, 'presence-snapshot', parsed.topic)) {
					try {
						observeAsync('presence snapshot hook', presence.sync(ws, parsed.topic, platform), ws)
					} catch (error) {
						reportSocketDiagnostic('presence snapshot hook', ws, error)
					}
				}
				return
			case 'presence-update':
				_presenceMsgCtx.data = parsed
				_presenceMsgCtx.platform = platform
				try {
					observeAsync('presence message hook', presence.hooks.message(ws, _presenceMsgCtx), ws)
				} catch (error) {
					reportSocketDiagnostic('presence message hook', ws, error)
				} finally {
					_presenceMsgCtx.data = null
					_presenceMsgCtx.platform = null
				}
				return
		}
	}
})

// Module-scoped decoder and scratch envelopes to avoid per-frame allocations on the cursor hot path.
const _unhandledDecoder = new TextDecoder()
const snapshotLimiter = createSnapshotLimiter()
const _cursorMsgCtx = { data: null, platform: null }
const _presenceMsgCtx = { data: null, platform: null }

/**
 * Adapter session-resume hook. Fires on WebSocket reconnect when the
 * client presents its previous sessionId + per-topic lastSeenSeqs.
 * The replay extension's resumeHook iterates the topics and gap-fills
 * each via the existing __replay:{topic} pipeline. Without this hook,
 * reconnects fall through to live mode and the client refetches via
 * initial subscribe (visible flicker on a busy board).
 */
export const resume = replay.resumeHook()

/**
 * Framework-level 0.6 configuration. realtime() is used as the one-call
 * config seam only - its module-level setters install the tenant resolver,
 * protocol-version signal, and admin handler - while the hand-rolled hooks
 * above stay in charge of the actual open/close/message lifecycle (they
 * carry the presence/cursor/registry/denial wiring realtime()'s generic
 * hook set does not know about). bus/leader are deliberately NOT passed
 * here: init() above wires configureCron({ leader, bus }) itself, and a
 * second leader-only call would drop the bus.
 *
 * - tenant: opt-in per-connection isolation. The resolver reads the
 *   session's optional `tenant` field (set only by /demos/tenants);
 *   everyone else resolves null = unscoped, zero-cost. While a tenant is
 *   active, EVERY topic the connection touches is server-side scoped to
 *   `@t/<id>/...` - the demo page says so out loud.
 * - message: the app's message hook. realtime() binds it as the RPC policy
 *   of every socket its open hook admits.
 * - aggregateGenerationStore: one reset generation shared by every
 *   replica, so a `forget: 'reset'` aggregate (the privacy demo's windows)
 *   re-keys its noise the same way everywhere. realtime refuses reset
 *   aggregates on a cluster without it.
 * - subscribe / subscribeBatch: the app's topic gates (defined above).
 *   realtime() returns the adapter hooks that run them, which are exported
 *   below.
 * - admin: fail-closed observability plane at /__realtime/* (introspect,
 *   DLQ inspect + replay, lifeline metrics). Only admitted with a
 *   matching bearer ADMIN_TOKEN; unset token = nothing is ever admitted.
 * - protocolVersion: stale-bundle signal; pairs with configure({
 *   protocolVersion }) in the root layout.
 * - privacySecret: keys the differential-privacy noise stream for
 *   /demos/privacy's hybrid aggregate (required at init since realtime
 *   next.90; without it a subscriber could recompute and subtract the
 *   noise). Shared across replicas so they agree on the same draws. The
 *   dev fallback keeps zero-config local runs booting; real deployments
 *   must override DEMO_PRIVACY_SECRET or the noise is recomputable by
 *   anyone who reads this repo.
 */
const privacySecret = env.DEMO_PRIVACY_SECRET || (
	process.env.NODE_ENV === 'production'
		? (() => { throw new Error('DEMO_PRIVACY_SECRET is required in production') })()
		: 'demo-privacy-noise-secret'
)

const realtimeConfig = realtime({
	message,
	aggregateGenerationStore: aggregateGenerations,
	tenant: (user) => user?.tenant ?? null,
	subscribe: subscribeGate,
	subscribeBatch: subscribeBatchGate,
	privacySecret,
	admin: {
		requires: (request) => isAuthorizedAdminBearer(request, env.ADMIN_TOKEN)
	},
	protocolVersion: PROTOCOL_VERSION
})

/**
 * Admin request handler (Web Request -> Response). The adapter auto-mounts
 * it on /__realtime/* ahead of the SSR catch-all when hooks.ws exports it.
 */
export const admin = realtimeConfig.admin

/**
 * The adapter's subscribe hooks. realtime() builds them around the gates
 * above: they refuse another tenant's topics, hand the gates the logical
 * topic, and are the path tenant-scoped stream subscribes must take.
 * Missing hooks stop startup rather than leave every subscribe admitted.
 * They are exported straight from realtime()'s result so the Vite plugin
 * can see that they arm strict wire-subscribe authorization.
 */
requireSubscribeHooks(realtimeConfig)
export const { subscribe, subscribeBatch } = realtimeConfig
