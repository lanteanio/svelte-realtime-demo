/**
 * Which RPCs the abuse limiter counts.
 *
 * The main limiter counts user ACTIONS (create a note, place a bid, set a
 * headline, shoot a target, sync a smooth world): 100 calls per 10 seconds per
 * visitor.
 *
 * Per-frame transport is different: a cursor move fires on every pointer event,
 * a smooth command/center on every input frame, and a doc update on every
 * keystroke (which enforces its own Redis byte allowance in beforeExecute).
 *
 * Board role & drag RPCs (`observeBoard`, `participateBoard`, `moveNote`) are
 * NOT fully exempt: they bypass the 100/10s user-action bucket so opening a
 * home page with 100 boards or dragging at 120 Hz works smoothly, while
 * `beforeExecute` enforces a dedicated high-ceiling limiter (150/s per socket,
 * 450/s per source) and `moveNote` enforces an 8 ms per-socket throttle.
 */

const BOARD_HIGH_CEILING = new Set([
	'boards/notes/moveNote',
	'boards/cursors/observeBoard',
	'boards/cursors/participateBoard'
])

/**
 * Framework-generated per-frame transport endpoints, anchored to exact leaf
 * action names so heavy actions like `__smooth/shoot` (lag-comp raycast +
 * broadcast) and `__smooth/sync` (full NPC snapshot) remain rate-limited.
 */
const GENERATED_PER_FRAME = /\/__(?:cursor\/(?:move|reportViewport)|smooth\/(?:command|center))$/
const DOCUMENT_TRANSPORT = /\/__doc\/(update|close)$/

/**
 * True when an RPC is high-frequency board transport/role setup gated by the
 * dedicated high-ceiling limiter instead of the 100/10s user-action bucket.
 *
 * @param {string} rpcPath
 * @returns {boolean}
 */
export function isHighCeilingBoardRpc(rpcPath) {
	if (typeof rpcPath !== 'string' || rpcPath === '') return false
	return BOARD_HIGH_CEILING.has(rpcPath)
}

/**
 * True when an RPC carries per-frame transport and must not be charged to the
 * 100/10s user-action abuse budget.
 *
 * @param {string} rpcPath
 * @returns {boolean}
 */
export function isPerFrameRpc(rpcPath) {
	if (typeof rpcPath !== 'string' || rpcPath === '') return false
	return GENERATED_PER_FRAME.test(rpcPath) || DOCUMENT_TRANSPORT.test(rpcPath)
}
