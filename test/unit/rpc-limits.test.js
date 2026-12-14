import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isHighCeilingBoardRpc, isPerFrameRpc } from '../../src/lib/server/rpc-limits.js'

// Paths as the live registry generates them. Written out rather than derived
// so this test states the contract instead of restating the implementation.
const HIGH_CEILING_BOARD = [
	'boards/notes/moveNote',
	'boards/cursors/observeBoard',
	'boards/cursors/participateBoard'
]

const PER_FRAME = [
	// Every pointer event.
	'demos/multiplayer/lounge/__cursor/move',
	'demos/multiplayer/lounge/__cursor/reportViewport',
	'demos/collab-editor/crdtRoom/__cursor/move',
	'demos/collab-editor/offsetRoom/__cursor/move',
	// Every input frame (command & center only; shoot & sync stay rate-limited).
	'demos/arena/arena/__smooth/command',
	'demos/arena/arena/__smooth/center',
	'demos/shooter/shooter/__smooth/command',
	'demos/shooter/shooter/__smooth/center',
	// Every keystroke.
	'demos/kanban/kanban/__doc/update',
	'demos/kanban/kanban/__doc/close',
	'demos/collab-editor/editorDoc/__doc/update'
]

const COUNTED = [
	'demos/kanban/kanban/__doc/sync',
	'demos/collab-editor/editorDoc/__doc/sync',
	'demos/kanban/kanban/__doc/update/nested',
	// Heavy smooth RPCs (lag-comp raycast + full world sync) must be rate-limited.
	'demos/arena/arena/__smooth/sync',
	'demos/arena/arena/__smooth/shoot',
	'demos/shooter/shooter/__smooth/sync',
	'demos/shooter/shooter/__smooth/shoot',
	// A click, and the one generated family that is a spam vector.
	'demos/multiplayer/lounge/__reaction/emit',
	'demos/collab-editor/crdtRoom/__reaction/emit',
	// Stream subscribes: once per room, not per frame.
	'demos/multiplayer/lounge/__cursors',
	'demos/collab-editor/crdtRoom/__cursors',
	'demos/lobbies/lobby/__cursors',
	'demos/chat/chat/__cursors',
	// Ordinary declared actions.
	'demos/multiplayer/lounge/setHeadline',
	'boards/notes/createNote',
	'boards/cursors/observeBoardAgain',
	'boards/cursors/participateBoard/action',
	'demos/auctions/auction/placeBid'
]

test('high-ceiling board RPCs route to the dedicated high-ceiling limiter, not full exemption', () => {
	for (const path of HIGH_CEILING_BOARD) {
		assert.equal(isHighCeilingBoardRpc(path), true, `${path} must use the high-ceiling board limiter`)
		assert.equal(isPerFrameRpc(path), false, `${path} must not bypass all rate limits`)
	}
	assert.equal(isHighCeilingBoardRpc('boards/notes/createNote'), false)
	assert.equal(isHighCeilingBoardRpc(''), false)
	assert.equal(isHighCeilingBoardRpc(undefined), false)
})

test('per-frame transport is never charged to the user-action abuse budget', () => {
	for (const path of PER_FRAME) {
		assert.equal(isPerFrameRpc(path), true, `${path} must bypass the user-action limiter`)
		assert.equal(isHighCeilingBoardRpc(path), false, `${path} is not a board high-ceiling path`)
	}
})

test('actions, smooth shoot/sync, and subscribes stay counted', () => {
	for (const path of COUNTED) {
		assert.equal(isPerFrameRpc(path), false, `${path} must remain rate limited`)
		assert.equal(isHighCeilingBoardRpc(path), false, `${path} must not bypass the user-action limiter`)
	}
})

test('the family match is anchored to whole segments', () => {
	// A room whose name merely starts with a family name must not inherit the
	// exemption, and a bare mention of the word must not either.
	assert.equal(isPerFrameRpc('demos/x/__cursorish/move'), false)
	assert.equal(isPerFrameRpc('demos/x/room/cursor/move'), false)
	assert.equal(isPerFrameRpc('demos/x/__doc'), false)
	assert.equal(isPerFrameRpc(''), false)
	assert.equal(isPerFrameRpc(undefined), false)
})
