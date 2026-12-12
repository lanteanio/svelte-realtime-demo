import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'
import pg from 'pg'
import { loadMigrations } from '../../scripts/migration-files.mjs'
import { BOARD_LIMITS, BOARD_WINDOW_EVENTS } from '../../src/lib/server/board-capacity.js'
import { loadBoardDatabase } from '../helpers/board-database.js'
import { postgresNoteUndo } from '../../src/lib/server/note-undo.js'
import { anonymousSourceUuid, sourceDigest } from '../../src/lib/server/rpc-budget-key.js'

const connectionString = process.env.POSTGRES_TEST_DATABASE_URL
assert.ok(connectionString, 'POSTGRES_TEST_DATABASE_URL must be a disposable database')
const schema = 'capacity_' + randomUUID().replaceAll('-', '')
const admin = new pg.Pool({ connectionString })
const pool = new pg.Pool({ connectionString, options: '-c search_path=' + schema })
const undo = postgresNoteUndo(pool)
let historic
let historicalStats
let historicalShare
let migratedLimits
let app
const count = async scope => {
	const { rows: [row] } = await pool.query('SELECT boards,notes,bytes FROM board_capacity_usage WHERE scope=$1',[scope])
	return row ? Object.fromEntries(Object.entries(row).map(([field, value]) => [field, Number(value)])) : { boards: 0, notes: 0, bytes: 0 }
}
async function board(owner = null) {
	const { rows: [row] } = await pool.query('INSERT INTO board(title,slug,capacity_owner) VALUES ($1,$2,$3) RETURNING board_id', ['Test', randomUUID(), owner])
	return row.board_id
}
async function note(boardId, owner, content = 'note') {
	const { rows: [row] } = await pool.query('INSERT INTO note(board_id,creator_name,content,capacity_owner) VALUES ($1,$2,$3,$4) RETURNING note_id', [boardId, 'Test',content,owner])
	return row.note_id
}

before(async () => {
	await admin.query('CREATE SCHEMA ' + schema)
	const migrations = await loadMigrations()
	const migration = migrations.find(m => m.name.startsWith('008_'))
	for (const item of migrations.filter(m => m.name < migration.name)) await pool.query(item.sql)
	const { rows: [b] } = await pool.query("INSERT INTO board(title,slug) VALUES ('Existing','existing') RETURNING board_id")
	historic = b.board_id
	await pool.query("INSERT INTO note(board_id,creator_name,content,is_archived) VALUES ($1,'Test','A',false),($1,'Test','B',true)", [historic])
	await pool.query(migration.sql)
	historicalStats = await count('board:' + historic)
	for (const item of migrations.filter(m => m.name > migration.name)) {
		if (!item.name.startsWith('013_')) {
			await pool.query(item.sql)
			continue
		}
		const network = randomUUID()
		const { rows: [example] } = await pool.query("INSERT INTO board(title,slug) VALUES ('Example','stress-me-out') RETURNING board_id")
		const { rows: [first] } = await pool.query(
			"INSERT INTO note(board_id,creator_name,capacity_source,is_archived) SELECT $1,'Test',$2,i=2 FROM generate_series(1,97) i RETURNING note_id",
			[example.board_id, network]
		)
		await undo.remove(example.board_id, first.note_id, randomUUID())
		await pool.query(item.sql)
		historicalShare = await count('example:' + example.board_id + ':' + network)
	}
	const { rows: limits } = await pool.query('SELECT kind, boards, notes, bytes FROM board_capacity_limit')
	migratedLimits = Object.fromEntries(limits.map(({ kind, boards, notes, bytes }) => [kind, { boards, notes, bytes: Number(bytes) }]))
	const url = new URL(connectionString)
	url.searchParams.set('options','-c search_path=' + schema)
	app = await loadBoardDatabase({ DATABASE_URL: url.href })
})
after(async () => {
	await app?.closeDatabase()
	await pool.end()
	await admin.query('DROP SCHEMA ' + schema + ' CASCADE')
	await admin.end()
})
beforeEach(async () => {
	await pool.query('DELETE FROM board')
	for (const [kind, cap] of Object.entries(migratedLimits)) {
		await pool.query('UPDATE board_capacity_limit SET boards=$2,notes=$3,bytes=$4 WHERE kind=$1',[kind,cap.boards,cap.notes,cap.bytes])
	}
})

test('migration charges active and archived legacy rows, then cascades release every reservation', async () => {
	assert.equal(historicalStats.boards,1)
	assert.equal(historicalStats.notes,2)
	assert.ok(historicalStats.bytes > 1280)
	assert.equal(historicalShare.notes, 97)
	assert.equal((await pool.query("SELECT scope FROM board_capacity_usage WHERE scope LIKE 'example:%'")).rowCount, 0)
	assert.deepEqual(await count('fleet'), { boards: 0, notes: 0, bytes: 0 })
	assert.deepEqual(await count('visitor:legacy'), { boards: 0, notes: 0, bytes: 0 })
})

test('independent concurrent admissions cannot exceed creator, board or fleet rows', async () => {
	const alice = randomUUID(), bob = randomUUID()
	await pool.query("UPDATE board_capacity_limit SET boards=1 WHERE kind='visitor'")
	const boards = await Promise.allSettled([board(alice),board(alice)])
	assert.equal(boards.filter(x => x.status === 'fulfilled').length,1)
	assert.equal(boards.find(x => x.status === 'rejected').reason.detail,'visitor')
	const first = boards.find(x => x.status === 'fulfilled').value
	const other = await board(bob)
	await pool.query("UPDATE board_capacity_limit SET notes=2 WHERE kind IN ('fleet','board')")
	const writes = await Promise.allSettled([note(first,alice),note(first,bob),note(first,alice)])
	assert.equal(writes.filter(x => x.status === 'fulfilled').length,2)
	assert.equal(writes.find(x => x.status === 'rejected').reason.code,'P0B01')
	await assert.rejects(note(other,randomUUID()), { code:'P0B01',detail:'fleet' })
	await pool.query("UPDATE board_capacity_limit SET notes=8 WHERE kind='fleet'")
	await assert.rejects(note(first,randomUUID()), { code:'P0B01',detail:'board' })
	assert.equal((await count('fleet')).notes,2)
})

test('UTF-8 updates reserve deltas before commit and protect byte caps across owners', async () => {
	const owner = randomUUID(), id = await board(owner)
	const noteId = await note(id,owner,'x')
	const baseline = (await count('fleet')).bytes
	await pool.query("UPDATE board_capacity_limit SET bytes=$1 WHERE kind='visitor'",[baseline+2])
	await pool.query('UPDATE note SET content=$1 WHERE note_id=$2',['\u20ac',noteId])
	assert.equal((await count('fleet')).bytes, baseline+2)
	await assert.rejects(pool.query('UPDATE note SET content=$1 WHERE note_id=$2',['\u20ac!',noteId]), {code:'P0B01',detail:'visitor'})
	assert.equal((await pool.query('SELECT content FROM note WHERE note_id=$1',[noteId])).rows[0].content,'\u20ac')
	await pool.query("UPDATE board_capacity_limit SET bytes=$1 WHERE kind='board'",[baseline+2])
	await assert.rejects(note(id,randomUUID()), {code:'P0B01',detail:'board'})
	await pool.query("UPDATE board_capacity_limit SET bytes=$1 WHERE kind='fleet'",[baseline+2])
	await assert.rejects(board(randomUUID()), {code:'P0B01',detail:'fleet'})
	await pool.query("UPDATE note SET content='' WHERE note_id=$1",[noteId])
	assert.equal((await count('fleet')).bytes, baseline-1)
})

test('one network shares board and note allowances across visitors and preserves its charge through undo', async () => {
	const network = randomUUID()
	const other = randomUUID()
	const owner = randomUUID()
	await pool.query("UPDATE board_capacity_limit SET boards=1, notes=1 WHERE kind='source'")
	const parent = await app.createBoard({ title: 'From one network', slug: 'first', ownerId: owner, sourceId: network })
	await assert.rejects(app.createBoard({
		title: 'Same network', slug: 'other-visitor', ownerId: randomUUID(), sourceId: network
	}), { code: 'P0B01', detail: 'source' })
	const peer = await app.createBoard({ title: 'Other network', slug: 'peer', ownerId: randomUUID(), sourceId: other })
	assert.equal(Object.hasOwn(parent, 'capacity_source'), false)

	const create = ({ boardId, ownerId, sourceId }) => app.createNote({
		boardId, ownerId, sourceId, content: 'note', creatorName: 'Test', x: 1, y: 1, color: '#fef08a'
	})
	const original = await create({ boardId: parent.board_id, ownerId: owner, sourceId: network })
	assert.equal(Object.hasOwn(original, 'capacity_source'), false)
	await assert.rejects(create({ boardId: peer.board_id, ownerId: randomUUID(), sourceId: network }), { code: 'P0B01', detail: 'source' })
	await create({ boardId: parent.board_id, ownerId: randomUUID(), sourceId: other })

	const before = await count('source:' + network)
	const receipt = await undo.remove(parent.board_id, original.note_id, owner)
	assert.deepEqual(await count('source:' + network), before)
	await undo.restore(parent.board_id, receipt.token, owner)
	assert.deepEqual(await count('source:' + network), before)
	assert.equal(await app.forgetBoardCapacityOwner(owner), 2)
	assert.deepEqual(await count('source:' + network), before)
	assert.equal((await count('visitor:' + owner)).notes, 0)
	await pool.query('DELETE FROM board WHERE board_id=$1', [parent.board_id])
	assert.deepEqual(await count('source:' + network), { boards: 0, notes: 0, bytes: 0 })
})

test('the example board leaves room for a second network at the shipped note and byte limits', async () => {
	const network = async address => anonymousSourceUuid(
		await sourceDigest({ get: async () => 'ab'.repeat(32) }, 'key', address, {}), 'board-capacity-source'
	)
	const first = await network('192.0.2.1')
	const second = await network('192.0.2.2')
	const { board_id: boardId } = await app.createBoard({ title: 'Example', slug: 'stress-me-out' })
	const create = (sourceId, content = 'note', id = boardId) => app.createNote({
		boardId: id, ownerId: randomUUID(), sourceId, content, creatorName: 'Test', x: 1, y: 1, color: '#fef08a'
	})
	await pool.query(
		"INSERT INTO note(board_id,creator_name,capacity_source) SELECT $1,'Test',$2 FROM generate_series(1,$3::int)",
		[boardId, first, BOARD_LIMITS.example.notes - 1]
	)
	const writes = await Promise.allSettled([create(first), create(first)])
	assert.equal(writes.filter(write => write.status === 'fulfilled').length, 1)
	assert.equal(writes.find(write => write.status === 'rejected').reason.detail, 'example')
	const last = writes.find(write => write.status === 'fulfilled').value
	const actor = randomUUID()
	const receipt = await undo.remove(boardId, last.note_id, actor)
	await assert.rejects(create(first), { code: 'P0B01', detail: 'example' })
	await create(second)
	await create(first, 'ordinary', await board())
	await undo.restore(boardId, receipt.token, actor)
	assert.equal((await count('example:' + boardId + ':' + first)).notes, BOARD_LIMITS.example.notes)

	await pool.query('DELETE FROM note WHERE board_id=$1', [boardId])
	const large = '\u{1f331}'.repeat(2000)
	for (let i = 0; i < 15; i++) await create(first, large)
	await assert.rejects(create(first, large), { code: 'P0B01', detail: 'example' })
	await create(second, large)
	assert.equal((await count('board:' + boardId)).notes, 16)
})

test('migrated network shares leave fleet capacity for more than ten networks', async () => {
	assert.deepEqual(migratedLimits, BOARD_LIMITS)
	const { fleet, source } = migratedLimits
	for (const resource of ['boards', 'notes', 'bytes']) {
		assert.ok(source[resource] * 10 < fleet[resource], `${resource} must leave room beyond ten network shares`)
	}
	const fixture = await pool.connect()
	try {
		await fixture.query('BEGIN')
		const addBoard = () => fixture.query(
			'INSERT INTO board(title,slug,capacity_owner,capacity_source) VALUES ($1,$2,$3,$4)',
			['Example', randomUUID(), randomUUID(), randomUUID()]
		)
		// Model existing usage in the ledger and exercise admission with ordinary writes.
		await fixture.query("UPDATE board_capacity_usage SET boards=$1 WHERE scope='fleet'", [10 * source.boards])
		assert.equal((await addBoard()).rowCount, 1)
		await fixture.query("UPDATE board_capacity_usage SET boards=$1 WHERE scope='fleet'", [fleet.boards - 1])
		assert.equal((await addBoard()).rowCount, 1)
		await assert.rejects(addBoard(), { code: 'P0B01', detail: 'fleet' })
	} finally {
		await fixture.query('ROLLBACK')
		fixture.release()
	}
})

test('old restore SQL preserves creator ownership and a full board can move a note through undo', async () => {
	const creator = randomUUID(), actor = randomUUID(), id = await board(creator)
	const noteId = await note(id,creator)
	const before = await count('fleet')
	await pool.query("UPDATE board_capacity_limit SET bytes=1 WHERE kind='board'")
	const receipt = await undo.remove(id,noteId,actor)
	assert.deepEqual(await count('fleet'),before)
	await assert.rejects(note(id,actor), {code:'P0B01'})
	assert.equal((await undo.restore(id,receipt.token,actor)).note_id,noteId)
	assert.equal((await pool.query('SELECT capacity_owner FROM note WHERE note_id=$1',[noteId])).rows[0].capacity_owner,creator)
	assert.deepEqual(await count('fleet'),before)
	const second = await undo.remove(id,noteId,actor)
	await pool.query("UPDATE note_deletion SET expires_at=now()-interval '1 second' WHERE receipt_id=$1",[second.token])
	await undo.prune()
	assert.equal((await count('fleet')).notes,0)
	assert.equal((await count('visitor:'+creator)).notes,0)
})

test('real storage compacts the oldest protected notes in bounded batches and detaches only the erased owner', async () => {
	const alice = randomUUID(), bob = randomUUID()
	const b = await app.createBoard({ title:'Example',slug:'stress-me-out',ownerId:alice })
	const ordinary = await app.createBoard({ title:'Regular',slug:'ordinary',ownerId:bob })
	const kept = await app.createNote({ boardId:b.board_id, content:'kept', x:1,y:1,color:'#fef08a',creatorName:'Test',ownerId:alice })
	const saved = await app.createNote({ boardId:b.board_id, content:'restore',x:2,y:2,color:'#fef08a',creatorName:'Test',ownerId:alice })
	const receipt = await app.deleteNoteWithUndo(b.board_id,saved.note_id,bob)
	const other = await app.createNote({ boardId:ordinary.board_id,content:'other', x:1,y:1,color:'#fef08a',creatorName:'Test',ownerId:bob })
	await pool.query("INSERT INTO note(board_id,creator_name,created_at,capacity_owner) SELECT $1,'Test',now()-interval '2 days',$2 FROM generate_series(1,312)", [b.board_id,bob])
	await pool.query("UPDATE note SET created_at=now()-interval '2 days' WHERE note_id=$1",[other.note_id])
	const compacted = new Set()
	for (const size of [...Array(9).fill(32), 24]) {
		const events = await app.compactProtectedNotes('stress-me-out')
		assert.equal(events.length, size)
		for (const event of events) {
			assert.equal(event.event, 'deleted')
			assert.equal(event.board_id, b.board_id)
			compacted.add(event.note_id)
		}
	}
	assert.equal(compacted.size, 312)
	assert.deepEqual(await app.compactProtectedNotes('stress-me-out'), [])
	assert.ok(await app.getNote(other.note_id))
	const prior = await count('fleet')
	assert.equal(await app.forgetBoardCapacityOwner(alice),3)
	assert.deepEqual(await count('fleet'),prior)
	assert.equal((await count('visitor:'+alice)).bytes,0)
	assert.equal((await count('visitor:'+bob)).notes,1)
	const restored = await app.restoreDeletedNote(b.board_id,receipt.token,bob)
	assert.equal(restored.note_id,saved.note_id)
	assert.equal((await app.getNote(kept.note_id)).content,'kept')
	assert.equal(await app.forgetBoardCapacityOwner(alice),0)
	assert.ok((await app.boardCapacitySamples()).some(x=>x.kind==='board' && x.boards===1))
})

test('hydration and layouts follow the live append order across backward clock steps', async () => {
	const boardId = await board()
	const content = ['A', 'B', 'C']
	for (const text of content) {
		// Moving existing timestamps ahead simulates a clock adjustment before
		// the next creation without changing the database server's clock.
		await pool.query("UPDATE note SET created_at = created_at + interval '1 hour' WHERE board_id = $1", [boardId])
		await app.withBoardNoteLock(boardId, client => app.createNote({
			boardId, content: text, x: 100, y: 120, color: '#fef08a', creatorName: 'Test'
		}, client))
	}
	assert.deepEqual((await app.listNotes(boardId)).map(row => row.content), content)
})

test('legacy overlong board hydration returns at most the ordinary visible limit in deterministic order', async () => {
	const owner = randomUUID(), id = await board(owner)
	await pool.query("UPDATE board_capacity_limit SET notes=$1 WHERE kind='board'",[BOARD_LIMITS.board.notes+3])
	await pool.query("INSERT INTO note(board_id,creator_name,capacity_owner,created_at) SELECT $1,'Test',$2,now() + i * interval '1 millisecond' FROM generate_series(1,$3) AS i", [id,owner,BOARD_LIMITS.board.notes+3])
	await pool.query("UPDATE board_capacity_limit SET notes=$1 WHERE kind='board'",[BOARD_LIMITS.board.notes])
	const visible = await app.listNotes(id)
	assert.equal(visible.length,BOARD_LIMITS.board.notes)
	assert.deepEqual((await app.listNotes(id)).map(n=>n.note_id),visible.map(n=>n.note_id))
	assert.equal((await count('board:'+id)).notes,BOARD_LIMITS.board.notes+3)
	const removed = await app.deleteNoteWithUndo(id,visible[1].note_id,owner)
	const delta = removed[BOARD_WINDOW_EVENTS]
	assert.deepEqual(delta.map(x=>x.event),['deleted','created'])
	assert.equal(delta[0].note_id,visible[1].note_id)
	assert.equal(Object.hasOwn(delta[1].note,'capacity_owner'),false)
	assert.equal(JSON.stringify(removed).includes(delta[1].note_id),false)
	const restored = await app.restoreDeletedNote(id,removed.token,owner)
	const [refresh] = restored[BOARD_WINDOW_EVENTS]
	assert.equal(refresh.event,'refreshed')
	assert.deepEqual(refresh.notes,visible)
	assert.equal(refresh.notes.some(n=>Object.hasOwn(n,'capacity_owner')),false)
	assert.deepEqual((await app.listNotes(id)).map(n=>n.note_id),visible.map(n=>n.note_id))
	await pool.query("UPDATE board SET last_activity=now()-interval '2 hours' WHERE board_id=$1",[id])
	assert.deepEqual(await app.deleteStaleBoards(3600000,['stress-me-out']),[])
	const notices = await app.compactOversizedStaleBoard(3600000,['stress-me-out'])
	assert.equal(notices.filter(x=>x.event==='deleted').length,32)
	assert.equal(notices.filter(x=>x.event==='created').length,3)
	const subscribed = new Set(visible.map(n=>n.note_id))
	for (const row of notices) {
		if (row.event==='deleted') subscribed.delete(row.note_id)
		else { assert.equal(Object.hasOwn(row.note,'capacity_owner'),false); subscribed.add(row.note.note_id) }
	}
	assert.deepEqual([...subscribed],(await app.listNotes(id)).map(n=>n.note_id))
	assert.equal((await app.deleteStaleBoards(3600000,['stress-me-out']))[0].board_id,id)
	assert.equal((await count('fleet')).notes,0)
})

test('owner erasure waits for an admitted writer, and a delayed revoked admission rolls back', async () => {
	const owner = randomUUID()
	const b = await app.createBoard({title:'Owned',slug:'owned',ownerId:owner})
	const entered = Promise.withResolvers()
	const finish = Promise.withResolvers()
	const input = { boardId:b.board_id, content:'kept', x:1,y:1,color:'#fef08a',creatorName:'Test',ownerId:owner }
	const creating = app.createNote({...input,verifyActive:async () => { entered.resolve(); await finish.promise }})
	await entered.promise
	const forgetting = app.forgetBoardCapacityOwner(owner)
	finish.resolve()
	const [created, changed] = await Promise.all([creating,forgetting])
	assert.equal(changed,2)
	assert.ok(await app.getNote(created.note_id))
	assert.equal((await count('visitor:'+owner)).bytes,0)
	await assert.rejects(app.createNote({...input,verifyActive:async () => { throw new Error('revoked') }}),/revoked/)
	assert.equal((await count('fleet')).notes,1)
})

test('an in-flight older deletion moves the ownership stamp before Forget detaches its receipt', async () => {
	const owner = randomUUID(), actor = randomUUID(), id = await board(owner)
	const n = await note(id,owner)
	const older = await pool.connect()
	try {
		await older.query('BEGIN')
		const receipt = await postgresNoteUndo(older).remove(id,n,actor)
		const forgetting = app.forgetBoardCapacityOwner(owner)
		await older.query('COMMIT')
		assert.equal(await forgetting,2)
		assert.equal((await undo.restore(id,receipt.token,actor)).note_id,n)
		assert.equal((await count('visitor:'+owner)).bytes,0)
	} finally { await older.query('ROLLBACK'); older.release() }
})

test('unowned legacy writers bypass the visitor cap while remaining bounded by board and fleet caps', async () => {
	await pool.query("UPDATE board_capacity_limit SET boards=1,notes=2 WHERE kind='visitor'")
	await pool.query("UPDATE board_capacity_limit SET notes=3 WHERE kind='board'")
	await pool.query("UPDATE board_capacity_limit SET boards=3,notes=4 WHERE kind='fleet'")
	const first = await board(null)
	const second = await board(null)
	const third = await board(null)
	await assert.rejects(board(null), { code: 'P0B01', detail: 'fleet' })
	await note(first, null, 'one')
	await note(first, null, 'two')
	await note(first, null, 'three')
	await assert.rejects(note(first, null, 'four'), { code: 'P0B01', detail: 'board' })
	await note(second, null, 'four')
	await assert.rejects(note(third, null, 'five'), { code: 'P0B01', detail: 'fleet' })
	assert.equal((await count('visitor:legacy')).boards, 3)
	assert.equal((await count('visitor:legacy')).notes, 4)
	const samples = await app.boardCapacitySamples()
	assert.deepEqual(samples.find(x => x.kind === 'visitor'), {
		kind: 'visitor', boards: 0, notes: 0, bytes: 0,
		limits: { boards: 1, notes: 2, bytes: BOARD_LIMITS.visitor.bytes }
	})
	assert.equal(samples.find(x => x.kind === 'fleet').boards, 3)
	assert.equal(samples.find(x => x.kind === 'fleet').notes, 4)
	assert.equal(samples.find(x => x.kind === 'board').notes, 3)
})
