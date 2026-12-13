// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/kanban - one shared CRDT board via live.doc with map/array facets.
 *
 * The pitch: a three-column kanban everyone edits at once, with NO RPC
 * handlers at all. Every client holds a local replica of the document;
 * a write applies locally in the same tick and merges everywhere. Two
 * tabs moving the same card concurrently both survive, because every
 * array element carries its own CRDT identity - no index-shift races,
 * no server round trip deciding a winner.
 *
 * Data model (named containers on ONE document, one update stream):
 * - map 'cards'        : card id -> { title, color }
 * - array 'order-todo' : card ids in column order
 * - array 'order-doing'
 * - array 'order-done'
 *
 * Moving a card is delete-from-one-array + push-to-another inside
 * doc.transact(), so the move rides the wire as ONE atomic update: a
 * peer never observes the card in zero or two columns.
 *
 * Each reset starts a new topic. The generation guard excludes old
 * clients and an atomic Redis check excludes old snapshot writers.
 */

import { live } from 'svelte-realtime/server'
import { documents } from '$lib/server/redis'
import { DEMO_DOCUMENT_LIMITS } from '$lib/server/document-limits'
import { TOPICS } from '$lib/server/topics'

export const kanban = live.doc({
	...DEMO_DOCUMENT_LIMITS,
	topicArgs: 1,
	topic: (_ctx, generation) => TOPICS.demoKanbanBoard + ':' + generation,
	guard: (_ctx, generation) => documents.guard('kanban', generation),
	persist: documents.persist('kanban')
})
