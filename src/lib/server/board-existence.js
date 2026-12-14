import { getBoard } from '$lib/server/db'
import { createBoardExistenceCache } from '$lib/server/board-existence-cache'

export const boardExistence = createBoardExistenceCache((boardId) => getBoard(boardId))
