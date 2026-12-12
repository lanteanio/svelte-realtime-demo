// Both public galleries store one shared document. Bound incremental edits
// and the full retained state, including edits still waiting on dependencies.
export const DEMO_DOCUMENT_LIMITS = Object.freeze({
	maxUpdateBytes: 8 * 1024,
	maxDocumentBytes: 512 * 1024
})

// Meter bytes independently of the ordinary RPC allowance. Both fixed
// documents have zero topic arguments, so args[0] is the update byte array.
export const DOCUMENT_BYTE_BUDGET = { points: 64 * 1024, interval: 10_000 }
export const documentBudgetKey = key => 'documents:' + key

export function documentPage(path) {
	if (path === 'demos/kanban/kanban/__doc/update' || path === 'demos/kanban/kanban/__doc/sync') return 'kanban'
	if (path === 'demos/collab-editor/editorDoc/__doc/update' || path === 'demos/collab-editor/editorDoc/__doc/sync') return 'collab-editor'
	return null
}
