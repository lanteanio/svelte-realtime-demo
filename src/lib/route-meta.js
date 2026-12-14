/**
 * Unique per-route metadata (title, description, indexability) across the
 * home page, collaborative boards, and all 35 interactive demo routes.
 *
 * Keeps WCAG 2.4.2 unique page titles, OpenGraph/Twitter tags, canonical URLs,
 * and /sitemap.xml driven from one authoritative catalog.
 */

export const SITE_NAME = 'Svelte Realtime Demo'
export const OG_IMAGE_PATH = '/og.png'
export const OG_IMAGE_WIDTH = 1200
export const OG_IMAGE_HEIGHT = 630
export const OG_IMAGE_ALT = 'Svelte Realtime Live Demo Gallery: collaborative boards, CRDT docs, rooms, presence, and cluster WebSockets'

/** @type {Record<string, { title: string, description: string }>} */
export const ROUTE_META = {
	'/': {
		title: 'Svelte Realtime Demo - Live Boards & Realtime Gallery',
		description: 'Collaborative sticky-note boards and realtime examples for svelte-realtime and svelte-adapter-uws: CRDT docs, rooms, presence, cursors, replay and cluster WebSockets.'
	},
	'/demos/alarms': {
		title: 'Durable Alarms - Svelte Realtime Demo',
		description: 'Schedule durable one-shot server timers with live.alarm that survive worker restarts across a Redis-backed cluster.'
	},
	'/demos/arena': {
		title: 'AOI Smoothed Arena - Svelte Realtime Demo',
		description: 'Explore area-of-interest culling and level-of-detail streaming across 150 server-driven NPCs with live.smooth.'
	},
	'/demos/auctions': {
		title: 'Live Auctions & Push Bidding - Svelte Realtime Demo',
		description: 'Deadline-bounded parallel live.push invitations and real-time auction bidding across multiple browser tabs.'
	},
	'/demos/chaos': {
		title: 'Deterministic Chaos Simulator - Svelte Realtime Demo',
		description: 'Seeded drop-rate decision sequences demonstrating reproducible failure patterns for realtime test harnesses.'
	},
	'/demos/chat': {
		title: 'Multi-Room Live Chat - Svelte Realtime Demo',
		description: 'Create and join bounded Redis-backed chat rooms with typing indicators, presence rosters, and idempotent sends.'
	},
	'/demos/checkout': {
		title: 'Idempotent Checkout - Svelte Realtime Demo',
		description: 'Prevent duplicate order submissions across double-clicks and flaky reconnects using live.idempotent.'
	},
	'/demos/cluster-cron': {
		title: 'Cluster Leader Election & Cron - Svelte Realtime Demo',
		description: 'Observe Redis-backed leader leases gating a 1 Hz cluster-singleton live.cron ticker across server replicas.'
	},
	'/demos/collab-editor': {
		title: 'Collaborative CRDT Editor - Svelte Realtime Demo',
		description: 'Multi-user shared text editing with Yjs CRDT synchronization, live selections, and byte-budgeted document admission.'
	},
	'/demos/counter-resume': {
		title: 'Session Resume & Replay Counter - Svelte Realtime Demo',
		description: 'Simulate a network drop and watch a 1 Hz live stream catch up from the bounded replay buffer.'
	},
	'/demos/denials': {
		title: 'Topic Authorization & Denials - Svelte Realtime Demo',
		description: 'Test per-organization wire-subscribe authorization gates and structured client-side subscription denial feedback.'
	},
	'/demos/effect': {
		title: 'Reactive Server Effects - Svelte Realtime Demo',
		description: 'Trigger server-side live.effect side effects and push notifications in response to realtime topic publications.'
	},
	'/demos/flags': {
		title: 'Live Feature Flags - Svelte Realtime Demo',
		description: 'Toggle cluster-shared feature flags and propagate configuration changes immediately to every connected visitor.'
	},
	'/demos/flash-sales': {
		title: 'Flash Sales & Atomic Inventory - Svelte Realtime Demo',
		description: 'Race concurrent buyers against bounded atomic Redis stock counters and live inventory updates.'
	},
	'/demos/forget': {
		title: 'Right to Erasure (live.forget) - Svelte Realtime Demo',
		description: 'Leave visitor traces across streams and stores, then trigger full cross-replica erasure and session revocation.'
	},
	'/demos/from-seq': {
		title: 'Replay Buffer vs delta.fromSeq - Svelte Realtime Demo',
		description: 'Compare bounded replay-buffer catch-up against durable sequence-indexed delta.fromSeq recovery across pauses.'
	},
	'/demos/jobs': {
		title: 'Durable Background Jobs - Svelte Realtime Demo',
		description: 'Enqueue Postgres-backed background tasks with progress streaming, retries, and idempotency receipts.'
	},
	'/demos/kanban': {
		title: 'Collaborative CRDT Kanban Board - Svelte Realtime Demo',
		description: 'Shared drag-and-drop Kanban board backed by Yjs CRDT synchronization, undo receipts, and offline recovery.'
	},
	'/demos/lobbies': {
		title: 'Enumerable Game Lobbies - Svelte Realtime Demo',
		description: 'Browse live rooms with deterministic host ownership succession and reversible shortCodes share handles.'
	},
	'/demos/multiplayer': {
		title: 'Multiplayer Room & Live Cursors - Svelte Realtime Demo',
		description: 'Shared lounge demonstrating live presence rosters, pointer cursors, typing status, and ephemeral reactions.'
	},
	'/demos/news': {
		title: 'Realtime Newsroom & Inbound Webhooks - Svelte Realtime Demo',
		description: 'Publish HMAC-verified inbound webhook stories into a live newsroom with windowed trending leaderboards.'
	},
	'/demos/notifications': {
		title: 'Targeted & Scheduled Notifications - Svelte Realtime Demo',
		description: 'Deliver targeted per-user and scheduled live.push notifications across cluster replicas with an interactive inbox.'
	},
	'/demos/offline': {
		title: 'Offline Queue & Reconnect Replay - Svelte Realtime Demo',
		description: 'Queue mutations while offline and replay them idempotently once WebSocket connectivity returns.'
	},
	'/demos/ops': {
		title: 'Realtime Operations & Introspection - Svelte Realtime Demo',
		description: 'Inspect live handler registrations, stream metrics, DLQ entries, and cluster diagnostics from the ops panel.'
	},
	'/demos/outbound-webhooks': {
		title: 'Outbound Webhooks & Dead-Letter Queue - Svelte Realtime Demo',
		description: 'Dispatch HMAC-signed outbound webhooks with exponential retry backoff, receipt verification, and DLQ inspection.'
	},
	'/demos/pagination': {
		title: 'Cursor Pagination with Live Merges - Svelte Realtime Demo',
		description: 'Load historical pages with cursor pagination while live inserts merge at the head of the feed.'
	},
	'/demos/phases': {
		title: 'Attach Lifecycle & Atomic Publish Batch - Svelte Realtime Demo',
		description: 'Hold a stream attached by hand with attach() and detach(), and watch ctx.batch drop every buffered publish when it throws.'
	},
	'/demos/pressure': {
		title: 'Admission Shedding & Backpressure - Svelte Realtime Demo',
		description: 'Monitor live server pressure telemetry, sparklines, and two-tier background shedding under generated load.'
	},
	'/demos/privacy': {
		title: 'Differential Privacy Aggregates - Svelte Realtime Demo',
		description: 'Compare raw and privacy-preserving windowed mood aggregates with k-anonymity thresholds and noise protection.'
	},
	'/demos/schema-evolution': {
		title: 'Live Schema Evolution - Svelte Realtime Demo',
		description: 'Demonstrate forward- and backward-compatible payload transforms across rolling deployments.'
	},
	'/demos/shooter': {
		title: 'Lag-Compensated Hitscan Range - Svelte Realtime Demo',
		description: 'Test server-side rewind hit detection and artificial latency compensation on a smoothed realtime range.'
	},
	'/demos/tenants': {
		title: 'Multi-Tenant Topic Isolation - Svelte Realtime Demo',
		description: 'Switch between Acme, Globex, and public scopes to verify server-enforced tenant isolation and shared surfaces.'
	},
	'/demos/todos-rollback': {
		title: 'Optimistic Todos & Server Rollback - Svelte Realtime Demo',
		description: 'Optimistic todos that roll back when the server rejects an edit.'
	},
	'/demos/topk': {
		title: 'Windowed Top-K Leaderboards - Svelte Realtime Demo',
		description: 'Compare sliding, tumbling, and lifetime live.aggregate leaderboards driven by a tunable event firehose.'
	},
	'/demos/upload': {
		title: 'Chunked WebSocket File Uploads - Svelte Realtime Demo',
		description: 'Stream chunked file uploads over WebSockets with progress feedback, size limits, and idempotent assembly.'
	}
}

export const SITEMAP_PATHS = Object.keys(ROUTE_META)

/**
 * @param {string} segment
 */
function safeDecodeSegment(segment) {
	try {
		return decodeURIComponent(segment)
	} catch {
		return segment
	}
}

/**
 * Resolve unique title and description for any pathname, including dynamic
 * `/board/[slug]` and `/demos/chat/[roomId]` routes.
 *
 * @param {string} pathname
 * @param {Record<string, any>} [pageData]
 * @returns {{ title: string, description: string, canonicalPath: string }}
 */
export function resolveRouteMeta(pathname, pageData = {}) {
	const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : (pathname || '/')
	const exact = ROUTE_META[normalized]
	if (exact) return { ...exact, canonicalPath: normalized }

	if (normalized.startsWith('/board/')) {
		const slug = safeDecodeSegment(normalized.slice('/board/'.length))
		const boardTitle = typeof pageData?.board?.title === 'string' && pageData.board.title.trim()
			? pageData.board.title.trim()
			: slug
		return {
			title: `${boardTitle} - Collaborative Board - ${SITE_NAME}`,
			description: `Live collaborative sticky-note board "${boardTitle}" with cursors, presence and shared edits.`,
			canonicalPath: normalized
		}
	}

	if (normalized.startsWith('/demos/chat/')) {
		const roomId = safeDecodeSegment(normalized.slice('/demos/chat/'.length))
		return {
			title: `Chat Room ${roomId} - ${SITE_NAME}`,
			description: `Real-time chat room "${roomId}" with live messages, typing indicators, and member presence.`,
			canonicalPath: normalized
		}
	}

	return {
		title: SITE_NAME,
		description: ROUTE_META['/'].description,
		canonicalPath: normalized
	}
}
