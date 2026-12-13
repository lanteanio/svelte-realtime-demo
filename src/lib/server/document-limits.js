// Each public page stores one shared document. Bound incremental edits
// and the full retained state, including edits still waiting on dependencies.
export const DEMO_DOCUMENT_LIMITS = Object.freeze({
	maxUpdateBytes: 8 * 1024,
	maxDocumentBytes: 512 * 1024
})

// The generation precedes the state vector or update and the mount ID.
// Allow two visitors on one network to spend their full individual budgets.
export const DOCUMENT_BYTE_BUDGET = { points: 64 * 1024, interval: 10_000 }
export const DOCUMENT_SOURCE_BUDGET = { points: 128 * 1024, interval: 10_000 }
export const DOCUMENT_RESET_BYTES = 448 * 1024
// A Yjs client sends deletion history and pending bytes even when both
// replicas agree. Keep at least 1 KiB free for new edits on reconnect.
export const DOCUMENT_SYNC_RESET_BYTES = DEMO_DOCUMENT_LIMITS.maxUpdateBytes - 1024
export const DOCUMENT_RESET_HOUR_UTC = 2
export const documentBudgetKey = key => 'documents:' + key

export function documentPage(path) {
	if (path === 'demos/kanban/kanban/__doc/update' || path === 'demos/kanban/kanban/__doc/sync' || path === 'demos/kanban/kanban/__doc/close') return 'kanban'
	if (path === 'demos/collab-editor/editorDoc/__doc/update' || path === 'demos/collab-editor/editorDoc/__doc/sync' || path === 'demos/collab-editor/editorDoc/__doc/close') return 'collab-editor'
	return null
}
