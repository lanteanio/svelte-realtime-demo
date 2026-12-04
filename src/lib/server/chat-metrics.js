import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus'
import { metrics } from '$lib/server/metrics'
import { redis } from '$lib/server/redis'
import { createChatRooms } from './chat-rooms.js'
import { createCachedScrape } from './cached-scrape.js'

const duration = metrics.histogram('demo_chat_purge_seconds', 'Seconds spent purging and publishing a batch of chat messages.')
export function recordChatPurge(seconds) { duration.observe({}, seconds) }

const shared = createMetrics()
const rooms = shared.gauge('demo_chat_live_rooms', 'Active chat room leases, including active offered rooms.')
const reservations = shared.gauge('demo_chat_room_reservations', 'Active custom chat rooms charged to the fleet allowance.')
const legacyRooms = shared.gauge('demo_chat_legacy_unattributed_rooms', 'Fleet slots held by grandfathered custom rooms with no recorded creator.')
const legacyBytes = shared.gauge('demo_chat_legacy_unattributed_bytes', 'Unattributed historic bytes reserved against every sender until reclamation.')
const bytes = shared.gauge('demo_chat_retained_bytes', 'Serialized chat message bytes charged to the cluster.')
const backlog = shared.gauge('demo_chat_purge_backlog_rooms', 'Rooms awaiting a bounded message purge.')
const reconciled = shared.gauge('demo_chat_reconciliation_ready', 'One after a complete clean pass over chat lists and the old index.')
const verified = shared.gauge('demo_chat_last_reconciled_timestamp_seconds', 'Redis time of the last complete clean chat inventory pass.')
const reasons = ['owner_rooms', 'fleet_rooms', 'owner_bytes', 'fleet_bytes', 'legacy_pending', 'source_rooms', 'source_bytes']
let store

export const chatMetrics = createCachedScrape(async () => {
	if (redis.redis.status !== 'ready') return ''
	store ??= createChatRooms(redis.redis)
	const stats = await store.stats()
	rooms.set(stats.liveRooms)
	reservations.set(stats.rooms)
	legacyRooms.set(stats.legacyRooms)
	legacyBytes.set(stats.legacyBytes)
	bytes.set(stats.bytes)
	backlog.set(stats.backlog)
	reconciled.set(stats.ready ? 1 : 0)
	verified.set(stats.lastVerified)
	const rejected = reasons.map((reason) => `demo_chat_rejections_total{reason="${reason}"} ${stats.rejections[reason]}`)
	return [shared.serialize().trimEnd(), '# HELP demo_chat_rejections_total Shared chat storage refusals by budget.',
		'# TYPE demo_chat_rejections_total counter', ...rejected, ''].join('\n')
})
