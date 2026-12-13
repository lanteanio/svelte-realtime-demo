import { randomUUID } from 'node:crypto'
import { LiveError } from 'svelte-realtime/server'
import { createCrdtAuthority } from 'svelte-adapter-uws/plugins/crdt/replica'
import { DOCUMENT_FEEDBACK } from '../document-feedback.js'
import { DEMO_DOCUMENT_LIMITS, DOCUMENT_RESET_BYTES, DOCUMENT_RESET_HOUR_UTC, DOCUMENT_SYNC_RESET_BYTES } from './document-limits.js'
import { DEMO_TENANTS } from './tenants.js'
import { TOPICS } from './topics.js'

const pages = { kanban: TOPICS.demoKanbanBoard, 'collab-editor': TOPICS.demoCollabDoc }
const scopes = ['', ...DEMO_TENANTS.map(tenant => '@t/' + tenant + '/')]

// Both keys expire at the same Redis-clock boundary, even if nobody is
// connected. Racing workers can retire a given generation only once.
// Adopt a pre-upgrade snapshot for the rest of today if it fits.
const GENERATION = `
local id = redis.call('GET', KEYS[1])
if id and id ~= ARGV[1] then
    -- A rollback can leave the generation in place but write a 24h snapshot.
    redis.call('PEXPIREAT', KEYS[2], redis.call('PEXPIRETIME', KEYS[1]), 'LT')
    return id
end
local now = tonumber(redis.call('TIME')[1])
local offset = tonumber(ARGV[3]) * 3600
local deadline = now - (now - offset) % 86400 + 86400
if id or redis.call('STRLEN', KEYS[2]) >= tonumber(ARGV[4]) then
    redis.call('DEL', KEYS[2])
else
    redis.call('EXPIREAT', KEYS[2], deadline)
end
redis.call('SET', KEYS[1], ARGV[2], 'EXAT', deadline)
return ARGV[2]
`

// A debounce, lease acquisition or final store may finish after a reset.
const STORE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PXAT', redis.call('PEXPIRETIME', KEYS[1]))
return 1
`

function notify(ws, document, previous, generation) {
	try {
		ws.send(JSON.stringify({ topic: DOCUMENT_FEEDBACK, event: 'reset', data: { document, previous, generation } }))
	} catch { /* Reconnection checks the generation before any offline upload. */ }
}

export function createDemoDocuments(redis, prefix = '') {
	// One shared replica per page and worker. The package checks the exact
	// retained size (including pending data) when its running bound nears
	// the threshold. Only accepted edits and trusted syncs reach this copy.
	const shared = createCrdtAuthority({
		maxDocumentBytes: DOCUMENT_RESET_BYTES - 1,
		maxClusterUpdateBytes: DEMO_DOCUMENT_LIMITS.maxDocumentBytes
	})
	const documents = Object.entries(pages).map(([page, base]) => ({
		page, base, id: '', topic: '', loaded: false, retiring: false, pending: null, syncDirty: false,
		key: prefix + 'demos:' + page + ':doc:generation',
		snapshot: prefix + 'demos:' + page + ':doc:snapshot',
		mounts: new Map()
	}))
	const lookup = page => documents.find(doc => doc.page === page)
	const closed = new WeakSet()
	let timer

	function generation(page, previous = '') {
		const doc = lookup(page)
		return redis.eval(GENERATION, 2, doc.key, doc.snapshot, previous, randomUUID(), DOCUMENT_RESET_HOUR_UTC, DOCUMENT_RESET_BYTES)
	}

	async function update(doc) {
		if (!fitsSync(doc)) doc.retiring = true
		const id = await generation(doc.page, doc.retiring ? doc.id : '')
		if (id !== doc.id) {
			if (doc.topic) shared.drop(doc.topic)
			doc.id = id
			doc.topic = doc.base + ':' + id
			doc.loaded = false
			doc.syncDirty = false
			doc.retiring = false
			await shared.acquire(doc.topic)
		}
		for (const [ws, entry] of doc.mounts) {
			if (entry.id === id) continue
			notify(ws, doc.page, entry.id, id)
			// A failed first sync never joined the document topic. Its
			// client releases the local handle without sending a close RPC.
			// A pending load must still pass the guard after subscribing.
			const suffix = doc.base + ':' + entry.id
			if (ws.getTopics && !ws.getTopics().some(topic => topic.endsWith(suffix))) {
				doc.mounts.delete(ws)
				continue
			}
			// A tab that never releases its old mounts cannot retain a
			// succession of retired replicas on a long-lived socket.
			entry.expired ??= Date.now()
			if (Date.now() - entry.expired > 30_000) {
				try { ws.end(1012, 'document_reset') } catch { /* closed */ }
				doc.mounts.delete(ws)
			}
		}
	}

	// Serialize refreshes so a slow Redis read cannot roll a worker back.
	function refreshOne(doc) {
		if (!doc.pending) {
			doc.pending = update(doc).finally(() => { doc.pending = null })
		}
		return doc.pending
	}

	function refresh() {
		return Promise.all(documents.map(refreshOne))
	}

	function retire(doc) {
		if (doc.retiring) return
		doc.retiring = true
		// If a check is in flight, queue the compare-and-set behind it.
		// Failed rotations stay marked and retry on the next worker tick.
		const rotate = () => doc.retiring && refreshOne(doc)
		Promise.resolve(doc.pending).then(rotate, rotate).catch(() => {})
	}

	// Yjs sends the delete set and pending data back even on a fresh join.
	// If that alone exceeds maxUpdateBytes the client's refusal handler
	// reloads the same replica forever. Check once after a batch of edits
	// on the next worker tick, sync or snapshot.
	function fitsSync(doc) {
		if (!doc.syncDirty || doc.retiring) return true
		const upload = shared.diff(doc.topic, shared.stateVector(doc.topic))
		doc.syncDirty = false
		return upload && upload.length < DOCUMENT_SYNC_RESET_BYTES
	}

	function merge(doc, bytes, snapshot = false) {
		if (doc.retiring) return false
		if (bytes?.length) {
			const result = shared.admitUpdate(doc.topic, bytes, { source: 'cluster' })
			if (!result.ok) retire(doc)
			if (result.applied) doc.syncDirty = true
		}
		if (snapshot && !fitsSync(doc)) retire(doc)
		return !doc.retiring
	}

	function matches(doc, topic) {
		return doc.id && !doc.retiring && scopes.some(scope => topic === scope + doc.topic)
	}

	function persist(page) {
		const doc = lookup(page)
		return {
			async load(topic) {
				const [id, bytes] = await redis.mgetBuffer(doc.key, doc.snapshot)
				if (!matches(doc, topic) || id?.toString() !== doc.id) return null
				if (!merge(doc, bytes, true)) return null
				doc.loaded = true
				const full = shared.diff(doc.topic, null)
				return full?.length > 2 ? full : null
			},
			async store(topic, bytes) {
				if (!matches(doc, topic) || !merge(doc, bytes, true)) return
				doc.loaded = true
				const full = shared.diff(doc.topic, null)
				if (full) await redis.eval(STORE, 2, doc.key, doc.snapshot, doc.id, Buffer.from(full))
			}
		}
	}

	// The gallery has one board and one editor. Realtime manages separate
	// wire subscriptions per tenant, while Redis carries one logical topic
	// for each document. Keep cold joins, lease reads and repairs on that
	// same topic, including when only a tenant-scoped tab is open.
	function coordinate(cluster) {
		let handlers
		// A worker with no snapshot would count every relay with a
		// predecessor as pending. Cold joins load and request a diff.
		const active = topic => documents.find(doc => doc.loaded && matches(doc, topic))
		function receive(method, key, topic, bytes, origin = null) {
			const doc = active(topic)
			if (!doc || !merge(doc, bytes)) return
			for (const scope of scopes) {
				const name = scope + doc.topic
				if (name !== origin) handlers[method](key, name, bytes)
			}
			return doc
		}
		return {
			...cluster,
			onMessage(local) {
				handlers = local
				cluster.onMessage({
					onUpdate: (key, topic, bytes) => receive('onUpdate', key, topic, bytes),
					onSyncReply: (key, topic, bytes) => receive('onSyncReply', key, topic, bytes),
					onSyncRequest(key, topic, vector, from) {
						const doc = active(topic)
						if (!doc) return
						const diff = shared.diff(doc.topic, vector)
						if (diff) cluster.sendSyncReply(key, doc.topic, Array.from(diff), from)
					},
					hasTopic: (_key, topic) => !!active(topic)
				})
			},
			relayUpdate(key, topic, bytes) {
				const doc = receive('onUpdate', key, topic, bytes, topic)
				if (doc) cluster.relayUpdate(key, doc.topic, bytes)
			},
			requestSync(key, topic, vector) {
				const doc = active(topic)
				if (doc) cluster.requestSync(key, doc.topic, vector)
			},
			acquirePersistDetailed(topic) {
				const doc = active(topic)
				return doc ? cluster.acquirePersistDetailed(doc.topic) : { acquired: false }
			}
		}
	}

	return {
		generation, persist, coordinate, refresh,
		start() {
			if (timer) return
			const tick = () => refresh().catch(() => {})
			tick()
			timer = setInterval(tick, 1000)
			timer.unref()
		},
		stop() {
			clearInterval(timer)
			timer = undefined
			for (const doc of documents) doc.mounts.clear()
			shared.destroy()
		},
		guard(page, id) {
			const doc = lookup(page)
			return !!id && doc.id === id && !doc.retiring
		},
		async sync(ws, page, id, mount) {
			const doc = lookup(page)
			await refreshOne(doc)
			if (closed.has(ws)) throw new LiveError('CONNECTION_CLOSED', 'Connection closed')
			if (doc.id !== id || doc.retiring) {
				if (typeof id === 'string' && id.length <= 36 && doc.id !== id) notify(ws, page, id, doc.id)
				throw new LiveError('UNAVAILABLE', 'Shared document reset')
			}
			if (!Number.isInteger(mount) || mount < 0 || mount > 0xffffffff) throw new LiveError('INVALID_REQUEST', 'Invalid mount ID')
			const held = doc.mounts.get(ws)
			if (held && held.id !== id) throw new LiveError('UNAVAILABLE', 'Release the previous document first')
			const entry = held ?? { id, mounts: new Set() }
			if (!entry.mounts.has(mount) && entry.mounts.size >= 128) throw new LiveError('RATE_LIMITED', 'Document mount limit reached')
			entry.mounts.add(mount)
			doc.mounts.set(ws, entry)
		},
		release(ws, page, id, mount) {
			const doc = lookup(page)
			const held = doc.mounts.get(ws)
			if (held && held.id === id && held.mounts.delete(mount) && !held.mounts.size) doc.mounts.delete(ws)
		},
		close(ws) {
			closed.add(ws)
			for (const doc of documents) doc.mounts.delete(ws)
		}
	}
}
