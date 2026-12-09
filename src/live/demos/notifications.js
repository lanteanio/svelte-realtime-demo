// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/notifications - live.push request/reply + cluster registry
 * + 6-field live.cron scheduler.
 *
 * The pitch: pick another connected user, type a one-liner, hit Send.
 * The server calls `live.push({ userId }, 'demos:notification', ...)`
 * and AWAITS a reply - the recipient's tab pops a card with two
 * buttons (Got it / Dismiss); the value they click comes back as the
 * sender's RPC return. With "schedule N seconds" checked, the message
 * lands in a cluster-shared Redis hash drained by a `live.cron('* * * * * *')`
 * tick (6-field cron, fires every second). Cancel removes a
 * pending entry before it fires.
 *
 * Three feature primitives in one demo:
 *
 *  - live.push(target, event, data, { timeoutMs })
 *      - realtime's server-initiated request/reply. Local-instance
 *      hits go through `platform.request(ws, ...)` (no Redis hop);
 *      cross-instance hits fall through `live.configurePush({
 *      remoteRegistry })` to `registry.request(userId, ...)`. Wired
 *      in src/hooks.ws.js.
 *
 *  - The extensions cluster connection registry
 *      - src/lib/server/redis.js exports `registry`; hooks.ws.js
 *      runs `registry.hooks.open` / `.close` per connection so the
 *      Redis-backed userId -> instance map stays current. Single-
 *      instance dev never hits the cluster path, but the wiring is
 *      production-shaped.
 *
 *  - live.cron with a 6-field schedule
 *      - added seconds-resolution cron expressions. Once any
 *      6-field schedule is registered, the engine's tick adapts from
 *      60s to 1Hz (sticky). Single-flight: a long-running tick won't
 *      overlap with itself; pushes inside the tick are fire-and-forget
 *      so the tick stays fast even when a recipient is offline and
 *      the push waits the full timeout.
 *
 * Storage is cluster-shared via Redis (the bounded scheduler queue in
 * $lib/server/notification-queue + capped LIST for the activity log). The
 * queue caps pending entries overall and per sender inside the same Redis
 * script that adds them, and the tick takes only due entries, a bounded
 * batch at a time. A scheduled push enqueued on
 * Replica A is visible to the leader-gated tick on Replica B; the
 * activity log appended on any replica is visible to subscribers on
 * every replica via the cluster pub/sub fan-out plus the loader read.
 */

import { live, LiveError } from 'svelte-realtime/server'
import { TOPICS } from '$lib/server/topics'
import { leader, redis, registry } from '$lib/server/redis'
import { metrics } from '$lib/server/metrics'
import { createNotificationQueue, NOTIFICATION_ACTIVITY_KEY as ACTIVITY_KEY, NOTIFICATION_ACTIVITY_CAP as ACTIVITY_CAP } from '$lib/server/notification-queue'
import { publishToEveryScope } from '$lib/server/tenants'

const PUSH_TIMEOUT_MS = 8000
const MAX_TEXT_LEN = 200
const MAX_SCHEDULE_SEC = 120
// Identities are UUIDs (src/lib/server/identity-session.js), so anything
// else cannot name a recipient and is refused before it is copied anywhere.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_NAME_LEN = 40

/**
 * Cut to `max` UTF-16 units without leaving half of a surrogate pair, and
 * replace any lone surrogate the client sent with U+FFFD. JSON.stringify
 * writes a lone surrogate as an escape that strict JSON decoders, Redis's
 * Lua cjson among them, refuse.
 */
function clip(value, max) {
	let out = value
	if (out.length > max) {
		out = out.slice(0, max)
		const last = out.charCodeAt(max - 1)
		if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1)
	}
	return out.toWellFormed()
}

const deliveryFailures = metrics.counter(
	'demo_notification_delivery_failures_total',
	'Notification delivery failures by public outcome.',
	['outcome']
)

const scheduleRefusals = metrics.counter(
	'demo_notification_schedule_refusals_total',
	'Scheduled notifications refused by the queue, by reason.',
	['reason']
)

function publicFailure(err) {
	const code = err instanceof LiveError ? err.code : null
	if (code === 'NOT_FOUND') return { kind: 'offline', code: 'OFFLINE', error: 'Recipient is offline' }
	if (code === 'TIMEOUT') return { kind: 'timeout', code: 'TIMEOUT', error: 'Notification timed out' }
	return { kind: 'error', code: 'DELIVERY_FAILED', error: 'Notification could not be delivered' }
}

const SCHEDULED_KEY = 'demos:notifications:scheduled'

let queue = null
function scheduledQueue() {
	queue ??= createNotificationQueue(redis.redis, SCHEDULED_KEY)
	return queue
}

async function listActivity() {
	const raws = await redis.redis.lrange(ACTIVITY_KEY, 0, -1)
	const out = []
	for (const raw of raws) {
		try { out.push(JSON.parse(raw)) } catch { /* skip corrupt */ }
	}
	return out
}

/**
 * LPUSH puts newest first; LTRIM bounds the list at ACTIVITY_CAP. The
 * single pipelined round-trip captures any evicted entry from the
 * post-LPUSH state via LRANGE(ACTIVITY_CAP, -1) before LTRIM drops
 * everything past the cap, so subscribers see a 'deleted' event per
 * evicted entry instead of a silent disappearance.
 */
async function appendActivity(entry, ctx) {
	// Stamp the worker that handled this step. On a multi-replica deployment
	// a schedule and its fire routinely land on different workers, and the
	// differing ids are what shows the cluster-shared queue and the
	// leader-gated cron distributing that work.
	//
	// This is NOT evidence of the connection registry relaying anything: it
	// says which instance ran a step, not how a push reached its recipient.
	// The delivery path recorded alongside is what reports that.
	entry.instance = (leader.instanceId ?? 'local').slice(0, 8)
	const raw = JSON.stringify(entry)
	const pipeline = redis.redis.multi()
	pipeline.lpush(ACTIVITY_KEY, raw)
	pipeline.lrange(ACTIVITY_KEY, ACTIVITY_CAP, -1)
	pipeline.ltrim(ACTIVITY_KEY, 0, ACTIVITY_CAP - 1)
	const results = await pipeline.exec()
	const evicted = /** @type {string[]} */ (results?.[1]?.[1] ?? [])
	for (const evictedRaw of evicted) {
		try {
			const dropped = JSON.parse(evictedRaw)
			publishToEveryScope(ctx, TOPICS.demoNotificationsActivity, 'deleted', { id: dropped.id })
		} catch { /* corrupt entry already evicted */ }
	}
	publishToEveryScope(ctx, TOPICS.demoNotificationsActivity, 'created', entry)
}

/**
 * Which way a push is about to travel, read from the cluster registry that
 * decides it.
 *
 * `live.push` picks its own path internally - a local socket goes through
 * `platform.request`, anything else falls through to `registry.request` - and
 * reports only the reply, so the one thing this demo exists to show is the one
 * thing the call does not tell you. Asking the registry the same question it
 * will ask is what makes the hop visible.
 *
 * Compared against `registry.instanceId`, never `leader.instanceId`: the
 * registry generates its own id and writes THAT into every connection row, so
 * the leader's id is an unrelated random string and comparing to it would
 * label every recipient remote, including on a single-instance dev box where
 * no hop is possible at all.
 *
 * A recipient with no row is not offline-by-omission here: the push still
 * runs, and its own NOT_FOUND is what settles that.
 */
async function deliveryPath(toUserId) {
	try {
		const owner = await registry.lookup(toUserId)
		if (!owner?.instanceId) return { via: 'unknown', toInstance: null }
		const via = owner.instanceId === registry.instanceId ? 'local' : 'cluster'
		return { via, toInstance: owner.instanceId.slice(0, 8) }
	} catch {
		// The badge is a teaching aid; a registry read that fails must not
		// take the notification down with it.
		return { via: 'unknown', toInstance: null }
	}
}

/**
 * Fire one push and report the outcome to the activity log.
 *
 * On reply: `delivered` (ack: 'ok') or `dismissed` (ack: 'dismiss').
 * On timeout: `timeout`. On NOT_FOUND: `offline`. The recipient is
 * offline if neither this instance's local registry nor the cluster
 * registry has them. Other LiveErrors surface as 'error'.
 *
 * Every outcome also carries the path the push took, so a delivery that
 * crossed instances is distinguishable from one that never left this one.
 *
 * Returns a flat object the sender's RPC can render in its outcome
 * banner without re-throwing.
 */
async function deliverPush(entry, ctx) {
	const { id, fromUserName, fromUserColor, toUserId, toUserName, text } = entry
	const path = await deliveryPath(toUserId)
	try {
		const reply = await live.push(
			{ userId: toUserId },
			'demos:notification',
			{ id, fromUserName, fromUserColor, text, sentAt: Date.now() },
			{ timeoutMs: PUSH_TIMEOUT_MS }
		)
		const ack = reply?.ack === 'dismiss' ? 'dismiss' : 'ok'
		await appendActivity({
			id: crypto.randomUUID(),
			ts: Date.now(),
			kind: ack === 'dismiss' ? 'dismissed' : 'delivered',
			pushId: id,
			fromUserName,
			toUserName,
			text,
			via: path.via,
			toInstance: path.toInstance
		}, ctx)
		return { ok: true, ack, via: path.via, toInstance: path.toInstance }
	} catch (err) {
		const failure = publicFailure(err)
		deliveryFailures.inc({ outcome: failure.kind })
		await appendActivity({
			id: crypto.randomUUID(),
			ts: Date.now(),
			kind: failure.kind,
			pushId: id,
			fromUserName,
			toUserName,
			text,
			via: path.via,
			toInstance: path.toInstance,
			code: failure.code,
			error: failure.error
		}, ctx)
		return { ok: false, ...failure, via: path.via, toInstance: path.toInstance }
	}
}

/**
 * Wipe the scheduler queue and the activity log. A scheduled push that
 * was queued 25 minutes ago and would have fired into a stale UI is
 * worse than cancelling it, so we drop pending entries on purge.
 * In-flight live.push awaiters (immediate sends) are not affected;
 * those resolve naturally.
 */
export async function purge(ctx) {
	// The purge returns exactly the listed entries it removed, so a 'deleted'
	// goes out for each of them and for nothing that arrived meanwhile.
	// An older replica can publish an unindexed entry to an open page. Its
	// row stays until the page reloads and reads the indexed list.
	const scheduled = await scheduledQueue().purge()
	const transaction = redis.redis.multi()
	transaction.lrange(ACTIVITY_KEY, 0, -1)
	transaction.del(ACTIVITY_KEY)
	const results = await transaction.exec()
	const activityRaws = /** @type {string[]} */ (results?.[0]?.[1] ?? [])

	for (const entry of scheduled) {
		publishToEveryScope(ctx, TOPICS.demoNotificationsScheduled, 'deleted', { id: entry.id })
	}
	for (const raw of activityRaws) {
		try {
			const entry = JSON.parse(raw)
			publishToEveryScope(ctx, TOPICS.demoNotificationsActivity, 'deleted', { id: entry.id })
		} catch { /* corrupt entry already gone */ }
	}
	return { scheduled: scheduled.length, activity: activityRaws.length }
}

/**
 * Send (or schedule) a notification. Object-arg form for clarity --
 * 4 positional args were getting awkward.
 *
 *   sendNotification({
 *     recipientId: 'uuid',
 *     recipientName: 'Visible Name',
 *     text: 'Hello there',
 *     scheduleSec: 0    // 0 = immediate; 1..120 = schedule N seconds out
 *   })
 *
 * Immediate sends return the deliver outcome (`{ ok, ack }` or
 * `{ ok: false, kind, error }`). Scheduled sends return
 * `{ ok: true, scheduled: true, id, fireAt }` and the entry shows up
 * in the scheduledNotifications stream.
 */
export const sendNotification = live(async (ctx, args) => {
	const { recipientId, recipientName, text, scheduleSec } = args ?? {}
	if (typeof recipientId !== 'string' || !UUID_RE.test(recipientId)) {
		throw new LiveError('VALIDATION', 'recipientId must be a visitor id')
	}
	if (recipientId === ctx.user?.id) {
		throw new LiveError('VALIDATION', 'cannot send to yourself')
	}
	if (typeof text !== 'string' || text.trim().length === 0) {
		throw new LiveError('VALIDATION', 'text required')
	}
	const cleanText = clip(text.trim(), MAX_TEXT_LEN)
	const sec = Math.max(0, Math.min(MAX_SCHEDULE_SEC, Number(scheduleSec) || 0))

	const fromUserName = typeof ctx.user?.name === 'string' ? clip(ctx.user.name, MAX_NAME_LEN) : '(unknown)'
	const fromUserColor = ctx.user?.color ?? '#888'
	const fromUserId = ctx.user?.id ?? null
	const toUserName = typeof recipientName === 'string' ? clip(recipientName, MAX_NAME_LEN) : '(unknown)'

	if (sec > 0) {
		const id = crypto.randomUUID()
		const fireAt = Date.now() + sec * 1000
		if (typeof fromUserId !== 'string' || !UUID_RE.test(fromUserId)) {
			throw new LiveError('VALIDATION', 'scheduling needs a visitor id')
		}
		const entry = { id, fromUserId, fromUserName, fromUserColor, toUserId: recipientId, toUserName, text: cleanText, fireAt }
		const queued = await scheduledQueue().enqueue(entry)
		if (queued !== 'OK') {
			scheduleRefusals.inc({ reason: queued.toLowerCase() })
			if (queued === 'SENDER_FULL') throw new LiveError('FULL', 'You already have the most scheduled notifications allowed; cancel one or wait for one to fire')
			if (queued === 'QUEUE_FULL') throw new LiveError('FULL', 'The schedule is full; try again when some notifications have fired')
			throw new LiveError('VALIDATION', 'notification could not be scheduled')
		}
		publishToEveryScope(ctx, TOPICS.demoNotificationsScheduled, 'created', entry)
		await appendActivity({
			id: crypto.randomUUID(),
			ts: Date.now(),
			kind: 'scheduled',
			pushId: id,
			fromUserName,
			toUserName,
			text: cleanText,
			fireAt
		}, ctx)
		return { ok: true, scheduled: true, id, fireAt }
	}

	const entry = {
		id: crypto.randomUUID(),
		fromUserId,
		fromUserName,
		fromUserColor,
		toUserId: recipientId,
		toUserName,
		text: cleanText
	}
	return deliverPush(entry, ctx)
})

/**
 * Cancel a pending scheduled notification before it fires. Throws
 * NOT_FOUND if the id has already fired or never existed. The queue
 * removes the entry and releases its sender's slot in one script and
 * hands back the removed entry, which supplies the activity-log payload
 * (sender / recipient names + the original text).
 */
export const cancelScheduled = live(async (ctx, id) => {
	if (typeof id !== 'string' || !UUID_RE.test(id)) throw new LiveError('VALIDATION', 'id required')
	const entry = await scheduledQueue().cancel(id)
	if (!entry) throw new LiveError('NOT_FOUND', 'no such scheduled notification')
	publishToEveryScope(ctx, TOPICS.demoNotificationsScheduled, 'deleted', { id })
	await appendActivity({
		id: crypto.randomUUID(),
		ts: Date.now(),
		kind: 'cancelled',
		pushId: id,
		fromUserName: entry.fromUserName,
		toUserName: entry.toUserName,
		text: entry.text
	}, ctx)
	return { ok: true, id }
})

/**
 * Live stream of pending scheduled notifications across all users.
 * One global queue keeps the demo simple; production would scope by
 * sender or recipient.
 */
export const scheduledNotifications = live.stream(
	TOPICS.demoNotificationsScheduled,
	async () => scheduledQueue().list(),
	{ merge: 'crud', key: 'id' }
)

/**
 * Live stream of recent activity. Capped client- and server-side at
 * ACTIVITY_CAP. Newest first; FIFO-evicted on overflow.
 */
export const recentActivity = live.stream(
	TOPICS.demoNotificationsActivity,
	async () => listActivity(),
	// Match Redis LPUSH, including receipts from a single tick that share a timestamp.
	{ merge: 'crud', key: 'id', prepend: true }
)

/**
 * Scheduler tick. 6-field cron: every second.
 *
 * Takes due entries off the queue, at most one bounded batch per tick
 * (the rest stay due for the next second), and fires each push
 * fire-and-forget. The push's reply (or timeout /
 * offline) lands in the activity stream when it resolves - the tick
 * itself does NOT await individual deliveries, so a recipient with the
 * inbox closed can't block the next tick.
 *
 * Taking is at most once. If Redis runs the take but its reply is lost,
 * or the worker stops before announcing the entries, as many as one batch
 * can miss the push and live events. The activity loader still reads the
 * fired receipt that Redis committed with removal from the shared queue.
 *
 * Single-flight; cluster-singleton via configureCron({ leader }) wired
 * in src/hooks.ws.js init.
 */
export const tickScheduler = live.cron('* * * * * *', TOPICS.demoNotificationsScheduled, async (ctx) => {
	// An entry a concurrent cancel removed first is not returned here, so
	// its 'deleted' is the cancel's to publish.
	const instance = (leader.instanceId ?? 'local').slice(0, 8)
	let due
	try {
		due = await scheduledQueue().takeDue(Date.now(), undefined, instance)
	} catch {
		// The driver error may include notification payloads. A lost reply
		// cannot establish whether the claim committed; only a reply permits dispatch.
		throw new Error('Could not claim due notifications')
	}
	for (const id of due.removed) announce(TOPICS.demoNotificationsScheduled, 'deleted', { id })
	for (const row of due.evicted) if (row?.id) announce(TOPICS.demoNotificationsActivity, 'deleted', { id: row.id })
	for (const receipt of due.receipts) announce(TOPICS.demoNotificationsActivity, 'created', receipt)
	for (const entry of due.entries) deliverPush(entry, ctx).catch(() => {})

	function announce(topic, event, data) {
		try {
			publishToEveryScope(ctx, topic, event, data)
		} catch {
			console.error('[notifications] Could not announce a claimed notification')
		}
	}
})
