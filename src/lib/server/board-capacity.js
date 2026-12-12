// Mirror the migration. Archived notes and undo receipts retain their charge.
export const BOARD_LIMITS = Object.freeze({
	fleet: { boards: 256, notes: 8192, bytes: 8388608 },
	board: { boards: 1, notes: 384, bytes: 524288 },
	visitor: { boards: 8, notes: 512, bytes: 786432 },
	source: { boards: 16, notes: 512, bytes: 524288 },
	example: { boards: 0, notes: 96, bytes: 131072 }
})
export const DETACHED_BOARD_OWNER = '00000000-0000-0000-0000-000000000000'
export const BOARD_WINDOW_EVENTS = Symbol('board note visibility changes')
export const BOARD_COMPACTION_BATCH = 32
export const PROTECTED_NOTE_AGE_MS = 24 * 60 * 60 * 1000

const empty = () => ({ boards: 0, notes: 0, bytes: 0 })
const dimensions = ['boards', 'notes', 'bytes']

function retainedBytes(kind, row) {
	const fields = kind === 'board' ? ['title', 'slug', 'background'] : ['content', 'color', 'creator_name']
	return fields.reduce((size, field) => size + Buffer.byteLength(row[field] ?? ''), kind === 'board' ? 256 : 512)
}

export function createMemoryBoardCapacity(limits = BOARD_LIMITS) {
	const usage = new Map()
	const examples = new Set()
	function change(kind, before, after) {
		const deltas = new Map()
		function add(row, direction) {
			if (!row) return
			const scopes = ['fleet', 'board:' + row.board_id]
			if (row.capacity_owner !== DETACHED_BOARD_OWNER) scopes.push('visitor:' + (row.capacity_owner ?? 'legacy'))
			if (row.capacity_source) {
				scopes.push('source:' + row.capacity_source)
				// During cascade, the board disappears before its notes and receipts.
				const share = 'example:' + row.board_id + ':' + row.capacity_source
				if (kind === 'note' && (examples.has(row.board_id) || usage.has(share))) scopes.push(share)
			}
			const bytes = retainedBytes(kind, row)
			for (const scope of scopes) {
				const delta = deltas.get(scope) ?? empty()
				delta[kind === 'board' ? 'boards' : 'notes'] += direction
				delta.bytes += direction * bytes
				deltas.set(scope, delta)
			}
		}
		add(before, -1)
		add(after, 1)
		const pending = []
		for (const [scope, delta] of deltas) {
			const current = usage.get(scope) ?? empty()
			const family = scope.split(':', 1)[0]
			const next = empty()
			for (const metric of dimensions) {
				next[metric] = current[metric] + delta[metric]
				if (scope !== 'visitor:legacy' && delta[metric] > 0 && next[metric] > limits[family][metric]) {
					throw Object.assign(new Error('Board storage capacity reached'), { code: 'P0B01', detail: family })
				}
			}
			pending.push([scope, next])
		}
		for (const [scope, next] of pending) {
			if (next.boards || next.notes) usage.set(scope, next)
			else usage.delete(scope)
		}
		if (kind === 'board') {
			if (before) examples.delete(before.board_id)
			if (after?.slug === 'stress-me-out') examples.add(after.board_id)
		}
	}
	return {
		change,
		samples() {
			const maxima = Object.fromEntries(Object.keys(limits).map(kind => [kind, empty()]))
			for (const [scope, counts] of usage) {
				if (scope === 'visitor:legacy') continue
				const family = scope.split(':', 1)[0]
				for (const metric of dimensions) maxima[family][metric] = Math.max(maxima[family][metric], counts[metric])
			}
			return Object.entries(maxima).map(([kind, used]) => ({ kind, ...used, limits: limits[kind] }))
		}
	}
}
