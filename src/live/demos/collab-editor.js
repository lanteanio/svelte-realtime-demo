// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/collab-editor - CRDT-anchored selections vs raw offsets.
 *
 * The pitch: two multiplayer rooms share ONE collaborative document,
 * and the only thing that differs between them is the selection layer.
 *
 * - live.doc() declares the shared document. Both panels bind their
 *   textarea to the same doc.text('body') facet, so every keystroke in
 *   either panel is the same CRDT edit stream - the comparison between
 *   the two selection modes is honest because the text underneath the
 *   selections is identical.
 * - offsetRoom declares selections: 'offset'. A selection is published
 *   as raw { start, end } offsets stamped on the caller's presence
 *   entry. Offsets are only correct while the document does not change
 *   underneath them: an insert BEFORE a remote selection shifts the
 *   text but not the stored offsets, so the highlight drifts onto the
 *   wrong characters.
 * - crdtRoom declares selections: 'crdt' and the client binds it to
 *   the document with room.bindDoc(doc). setSelection encodes the
 *   range as a position anchor inside the CRDT; room.selections
 *   resolves every peer's anchor back to CURRENT offsets reactively,
 *   so the highlight stays glued to the selected characters no matter
 *   who edits where.
 *
 * The selection modes are per-export config, not a topic arg, so the
 * comparison needs two exports on two fixed topics. Presence is
 * required by both: a selection is stamped on the caller's roster
 * entry, and a roster entry only exists once presence is set.
 *
 * The two rooms keep their roster across document resets. Each new
 * document gets its own topic and Redis fences late snapshot writers.
 */

import { live } from 'svelte-realtime/server'
import { documents } from '$lib/server/redis'
import { DEMO_DOCUMENT_LIMITS } from '$lib/server/document-limits'
import { TOPICS } from '$lib/server/topics'

export const editorDoc = live.doc({
	...DEMO_DOCUMENT_LIMITS,
	topicArgs: 1,
	topic: (_ctx, generation) => TOPICS.demoCollabDoc + ':' + generation,
	guard: (_ctx, generation) => documents.guard('collab-editor', generation),
	persist: documents.persist('collab-editor')
})

export const offsetRoom = live.multiplayer({
	topic: (ctx) => TOPICS.demoCollabOffset,
	topicArgs: 0,
	presence: (ctx) => ({ name: ctx.user.name, color: ctx.user.color }),
	selections: 'offset',
	reactions: true
})

export const crdtRoom = live.multiplayer({
	topic: (ctx) => TOPICS.demoCollabCrdt,
	topicArgs: 0,
	presence: (ctx) => ({ name: ctx.user.name, color: ctx.user.color }),
	selections: 'crdt'
})
