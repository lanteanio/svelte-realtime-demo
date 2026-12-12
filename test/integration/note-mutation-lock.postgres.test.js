import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import pg from 'pg'
import { loadBoardDatabase } from '../helpers/board-database.js'

const connectionString = process.env.POSTGRES_TEST_DATABASE_URL
assert.ok(connectionString, 'POSTGRES_TEST_DATABASE_URL must name a disposable PostgreSQL database')
const db = await loadBoardDatabase({ DATABASE_URL: connectionString, DATABASE_POOL_MAX: '1', DATABASE_CONNECT_TIMEOUT_MS: '500' })
const external = new pg.Pool({ connectionString, max: 1 })

after(async () => {
	await db.closeDatabase()
	await external.end()
})

test('a session lock spans committed delivery and never survives rollback or a failed publication', async () => {
	const board = await db.createBoard({ title: 'Committed delivery', slug: crypto.randomUUID() })
	const id = board.board_id
	const lockCount = async () => Number((await external.query(`
		SELECT count(*) AS locks FROM pg_locks WHERE locktype = 'advisory'
		  AND classid = 7319 AND objid = hashtext($1)::oid AND granted
	`, [id])).rows[0].locks)
	let deliveries = 0
	await assert.rejects(db.withBoardNoteLock(id, async (_client, afterCommit) => {
		afterCommit(() => { deliveries++ })
		throw new Error('transaction failed')
	}), /transaction failed/)
	assert.equal(deliveries, 0)
	assert.equal(await lockCount(), 0)
	await assert.rejects(db.withBoardNoteLock(id, async (client, afterCommit) => {
		const note = await db.createNote({
			boardId: id, content: 'Visible before delivery', x: 100, y: 100, color: '#fef08a', creatorName: 'Visitor'
		}, client)
		afterCommit(async () => {
			assert.equal(await lockCount(), 1)
			const seen = await external.query('SELECT content FROM note WHERE note_id = $1', [note.note_id])
			assert.equal(seen.rows[0].content, note.content)
			deliveries++
			throw new Error('publication failed')
		})
	}), /publication failed/)
	assert.equal(deliveries, 1)
	assert.equal(await lockCount(), 0)
})

test('a disconnect during delivery discards the checked-out connection and permits another writer', { timeout: 5000 }, async () => {
	const id = crypto.randomUUID()
	let disconnected
	await db.withBoardNoteLock(id, async (client, afterCommit) => {
		disconnected = client
		const { rows: [{ pid }] } = await client.query('SELECT pg_backend_pid() AS pid')
		afterCommit(async () => {
			const ended = new Promise(resolve => client.once('end', resolve))
			const { rows } = await external.query('SELECT pg_terminate_backend($1) AS terminated', [pid])
			assert.equal(rows[0].terminated, true)
			await ended
		})
	})
	await db.withBoardNoteLock(id, async client => {
		assert.notEqual(client, disconnected)
		assert.equal((await client.query('SELECT 1 AS ok')).rows[0].ok, 1)
	})
})

test('a pool of one completes every nested note-window mutation on the lock client', async () => {
	const board = await db.createBoard({ title: 'Single connection lock', slug: crypto.randomUUID() })
	const note = await db.createNote({
		boardId: board.board_id, content: 'Nested mutation', x: 100, y: 100,
		color: '#fef08a', creatorName: 'Visitor'
	})
	const actorId = crypto.randomUUID()
	let nestedMutationCompletedWhileLockHeld = false
	let timeout
	const externalTimeout = new Promise((_, reject) => {
		timeout = setTimeout(() => reject(new Error('single-connection note mutation exceeded the external timeout')), 4000)
	})
	try {
		await Promise.race([
			db.withBoardNoteLock(board.board_id, async client => {
				const created = await db.createNote({
					boardId: board.board_id, content: 'Nested create', x: 100, y: 100,
					color: '#fef08a', creatorName: 'Visitor', ownerId: actorId
				}, client)
				assert.equal(created.content, 'Nested create')
				const updated = await db.updateNote(note.note_id, { x: 200, y: 220 }, client)
				assert.equal(updated.x, 200)
				const [batched] = await db.batchUpdateNotes([{ note_id: note.note_id, x: 300, y: 320, z_index: 4 }], client)
				assert.equal(batched.x, 300)
				// Exercise the historic-window branch without inserting 513 notes.
				await client.query("UPDATE board_capacity_usage SET notes = $2 WHERE scope = 'board:' || $1", [board.board_id, 513])
				const receipt = await db.deleteNoteWithUndo(board.board_id, note.note_id, actorId, client)
				assert.equal(receipt.noteId, note.note_id)
				const restored = await db.restoreDeletedNote(board.board_id, receipt.token, actorId, client)
				assert.equal(restored.x, 300)
				assert.equal(restored.z_index, 4)
				nestedMutationCompletedWhileLockHeld = true
			}),
			externalTimeout
		])
	} catch (error) {
		await external.query('SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = $1 AND classid = 7319 AND objid = hashtext($2)', ['advisory', board.board_id])
		throw error
	} finally { clearTimeout(timeout) }
	assert.equal(nestedMutationCompletedWhileLockHeld, true)
	assert.equal(db.databasePool.totalCount, 1)
	const persisted = await db.getNote(note.note_id)
	assert.deepEqual({ x: persisted.x, y: persisted.y, z_index: persisted.z_index }, { x: 300, y: 320, z_index: 4 })
})
