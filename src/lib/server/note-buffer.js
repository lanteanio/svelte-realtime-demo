/**
 * Acknowledge one persisted drag-buffer generation.
 *
 * DB-side fields are refreshed from the UPDATE result, while x/y remain the
 * latest in-memory coordinates. Only the exact snapshotted generation becomes
 * clean; moves that arrived during the write remain dirty for the next flush.
 */
export function acknowledgeNoteFlush(entry, persistedVersion, fresh) {
	entry.note = { ...fresh, x: entry.note.x, y: entry.note.y }
	if (entry.version === persistedVersion) entry.dirty = false
}

/** Merge a non-position DB mutation without discarding a buffered drag. */
export function mergeNoteMutation(entry, fresh) {
	entry.note = entry.dirty ? { ...fresh, x: entry.note.x, y: entry.note.y } : fresh
}

/**
 * Reconcile a batch position write with moves that may have raced it.
 *
 * If no move arrived, the batch coordinates become the cache value. If a
 * later move arrived, its coordinates still need a write. Advancing the
 * generation invalidates timers queued behind the board lock.
 */
export function reconcileBatchPosition(entry, versionAtStart, fresh) {
	const moved = versionAtStart === undefined || entry.version !== versionAtStart
	if (moved) {
		entry.note = { ...fresh, x: entry.note.x, y: entry.note.y }
	} else {
		entry.note = fresh
	}
	entry.version++
	entry.dirty = moved
	return entry.note
}
