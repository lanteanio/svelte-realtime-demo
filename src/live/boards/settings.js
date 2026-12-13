// realtime-allow-public -- this anonymous collaborative demo is intentionally public.
/**
 * Board settings - live RPC and stream.
 *
 * Settings are board-level properties like title and background color.
 * merge: 'set' means the entire settings object is replaced on each
 * update (not merged field-by-field like CRUD).
 */

import { live, LiveError } from 'svelte-realtime/server'
import { boardWrite } from '$lib/server/board-capacity-metrics'
import { getBoard, updateBoard } from '$lib/server/db'
import { boardStreamArgs, validateBoardId, validateBoardFields } from '$lib/server/validate'
import { TOPICS } from '$lib/server/topics'
import { publishToEveryScope } from '$lib/server/tenants'
import { activityEvent } from '$lib/server/board-activity'

// Keep the wire errors in this live module so the client generator includes them.
function writeBoardData(operation) {
	return boardWrite(operation, (code, message) => {
		if (code === 'FULL') throw new LiveError('FULL', message)
	})
}

export const updateSettings = live(async (ctx, boardId, fields) => {
	validateBoardId(boardId)
	const clean = validateBoardFields(fields)
	if (Object.keys(clean).length === 0) throw new LiveError('VALIDATION', 'No valid fields to update')
	const board = await writeBoardData(() => updateBoard(boardId, clean))
	if (!board) throw new LiveError('NOT_FOUND', 'Board not found')
	publishToEveryScope(ctx, TOPICS.settings(boardId), 'set', board)
	// updateBoard already sets last_activity = now(), broadcast to home page
	publishToEveryScope(ctx, TOPICS.boards, 'updated', { board_id: board.board_id, title: board.title, slug: board.slug, last_activity: board.last_activity })
	if (clean.title !== undefined) {
		publishToEveryScope(ctx, TOPICS.activity(boardId), 'created', activityEvent(ctx, 'renamed the board'))
	}
	if (clean.background !== undefined) {
		publishToEveryScope(ctx, TOPICS.activity(boardId), 'created', activityEvent(ctx, 'changed the background'))
	}
	return board
})

export const settings = live.stream((ctx, boardId) => TOPICS.settings(boardId), async (ctx, boardId) => {
	return getBoard(validateBoardId(boardId))
}, { args: boardStreamArgs, merge: 'set', replay: true })
