export const STRESS_BOARD_TITLE = 'Stress test board'

/** Present the original seed consistently without changing stored names or URLs. */
export function boardTitle(board) {
	if (board?.slug === 'stress-me-out' && board.title === 'stress') return STRESS_BOARD_TITLE
	return board?.title ?? 'Untitled Board'
}
