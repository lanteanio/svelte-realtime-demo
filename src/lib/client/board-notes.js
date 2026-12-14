import { readable } from 'svelte/store'

/**
 * A loader or refreshed window starts with full rows. The latest stream
 * appends the remaining events in order, even when replay or a single paint
 * groups several layouts, edits and deletions. An id alone is a deletion.
 * Replacing a position always produces a new row for drag settlement.
 */
export function foldBoardNotes(events) {
	const rows = new Map()
	for (const event of events) {
		if (event.positions) {
			for (const [id, x, y, z_index] of event.positions) {
				const note = rows.get(id)
				if (note) rows.set(id, { ...note, x, y, z_index })
			}
		} else if (event.updated) {
			const { updated, ...note } = event
			if (rows.has(note.note_id)) rows.set(note.note_id, note)
		} else if (event.board_id === undefined) {
			rows.delete(event.note_id)
		} else {
			rows.set(event.note_id, event)
		}
	}
	return rows.size === events.length ? events : [...rows.values()]
}

/**
 * Compact each delivery into the stream's retained snapshot. Hydration
 * republishes that array synchronously without a new subscription or a
 * cursor reset. A list of distinct full rows needs no further compaction.
 * @param {import('svelte-realtime/client').StreamStore<any>} stream
 */
export function boardNotes(stream) {
	const store = readable(/** @type {any} */ (undefined), set => {
		let compacted
		return stream.subscribe(events => {
			if (!Array.isArray(events)) return set(events)
			const rows = events === compacted ? events : foldBoardNotes(events)
			if (rows !== events) {
				compacted = rows
				stream.hydrate(rows)
				return
			}
			compacted = undefined
			// The client can append replay data in place before publishing.
			set(rows.slice())
		})
	})
	return {
		subscribe: store.subscribe,
		error: stream.error,
		status: stream.status
	}
}
