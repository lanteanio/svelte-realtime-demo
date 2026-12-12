import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { loadBoardDatabase } from '../helpers/board-database.js'
import { test } from 'node:test'
import { createMemoryBoardCapacity, BOARD_LIMITS } from '../../src/lib/server/board-capacity.js'

test('fallback creator slots survive reconnect and shared note contents survive owner erasure', async () => {
	const db = await loadBoardDatabase()
	const ownerId = randomUUID()
	const make = (name, owner) => db.createBoard({ title:name, slug:name, ownerId:owner })
	const first = make('owned',ownerId)
	for (let i=1;i<BOARD_LIMITS.visitor.boards;i++) make('other-'+i,ownerId)
	assert.throws(() => make('refused',ownerId),{code:'P0B01',detail:'visitor'})
	const n = db.createNote({ boardId:first.board_id, content:'kept', creatorName:'Visitor',ownerId })
	const saved = db.createNote({ boardId:first.board_id, content:'undo', creatorName:'Visitor',ownerId })
	for (const row of [first,n,db.updateBoard(first.board_id,{title:'updated'}),db.updateNote(n.note_id,{color:'#bfdbfe'})]) {
		assert.equal(Object.hasOwn(row,'capacity_owner'),false)
	}
	const actor = randomUUID()
	const receipt = db.deleteNoteWithUndo(first.board_id,saved.note_id,actor)
	const fleetBefore = (await db.boardCapacitySamples()).find(x=>x.kind==='fleet')
	assert.equal(await db.forgetBoardCapacityOwner(ownerId), BOARD_LIMITS.visitor.boards + 2)
	assert.deepEqual((await db.boardCapacitySamples()).find(x=>x.kind==='fleet'),fleetBefore)
	assert.equal(db.getNote(n.note_id).content,'kept')
	assert.equal(db.restoreDeletedNote(first.board_id,receipt.token,actor).content,'undo')
	assert.equal(await db.forgetBoardCapacityOwner(ownerId),0)
	assert.ok(make('released',ownerId))
	assert.equal(db.listNotes(first.board_id).some(row=>Object.hasOwn(row,'capacity_owner')),false)
})

test('fallback accounting rejects multibyte growth atomically and returns capacity after release', () => {
	const limits = { ...BOARD_LIMITS, fleet:{boards:2,notes:2,bytes:1029},board:{boards:1,notes:2,bytes:1029},visitor:{boards:2,notes:2,bytes:1029} }
	const budget = createMemoryBoardCapacity(limits)
	const n = { board_id:'b',capacity_owner:'owner',content:'x',color:'',creator_name:'' }
	budget.change('note',null,n)
	budget.change('note',null,n)
	const unicode = { ...n,content:'\u20ac' }
	budget.change('note',n,unicode)
	assert.throws(()=>budget.change('note',n,unicode),{code:'P0B01'})
	assert.equal(budget.samples().find(x=>x.kind==='fleet').bytes,1028)
	budget.change('note',unicode,null)
	budget.change('note',null,unicode)
	assert.equal(budget.samples().find(x=>x.kind==='fleet').notes,2)
})

test('fallback accounting enforces a network share across visitors and releases it on deletion', () => {
	const limits = { ...BOARD_LIMITS, source: { boards: 1, notes: 1, bytes: 4096 } }
	const budget = createMemoryBoardCapacity(limits)
	const note = { board_id: 'board', capacity_owner: 'first', capacity_source: 'network', content: 'hello' }
	const neighbor = { ...note, capacity_owner: 'neighbor' }
	const peer = { ...neighbor, capacity_owner: 'peer', capacity_source: 'other-network' }
	budget.change('note', null, note)
	assert.throws(() => budget.change('note', null, neighbor), { code: 'P0B01', detail: 'source' })
	budget.change('note', null, peer)
	assert.equal(budget.samples().find(sample => sample.kind === 'fleet').notes, 2)
	budget.change('note', note, null)
	budget.change('note', null, neighbor)
	assert.equal(budget.samples().find(sample => sample.kind === 'source').notes, 1)
})

test('fallback example shares count undo receipts and release on board deletion', async () => {
	const db = await loadBoardDatabase()
	const { board_id: boardId } = await db.createBoard({ title: 'Example', slug: 'stress-me-out' })
	const create = sourceId => db.createNote({ boardId, ownerId: randomUUID(), sourceId, content: 'hello', creatorName: 'Test' })
	const network = randomUUID()
	const saved = create(network)
	for (let i = 1; i < BOARD_LIMITS.example.notes; i++) create(network)
	db.deleteNoteWithUndo(boardId, saved.note_id, randomUUID())
	assert.throws(() => create(network), { code: 'P0B01', detail: 'example' })
	assert.ok(create(randomUUID()))
	db.deleteBoard(boardId)
	assert.equal((await db.boardCapacitySamples()).find(sample => sample.kind === 'example').notes, 0)
})

test('fallback accounting exempts visitor:legacy from the visitor cap while enforcing board and fleet caps', () => {
	const limits = { ...BOARD_LIMITS, fleet:{boards:3,notes:4,bytes:100000},board:{boards:1,notes:2,bytes:100000},visitor:{boards:1,notes:1,bytes:100000} }
	const budget = createMemoryBoardCapacity(limits)
	for (const id of ['b1','b2','b3']) budget.change('board',null,{ board_id:id, capacity_owner:null, title:'t', slug:id, background:'' })
	assert.throws(()=>budget.change('board',null,{ board_id:'b4', capacity_owner:null, title:'t', slug:'b4', background:'' }),{code:'P0B01',detail:'fleet'})
	budget.change('note',null,{ board_id:'b1', capacity_owner:null, content:'a', color:'', creator_name:'' })
	budget.change('note',null,{ board_id:'b1', capacity_owner:null, content:'b', color:'', creator_name:'' })
	assert.throws(()=>budget.change('note',null,{ board_id:'b1', capacity_owner:null, content:'c', color:'', creator_name:'' }),{code:'P0B01',detail:'board'})
	assert.equal(budget.samples().find(x=>x.kind==='visitor').boards,0)
	assert.equal(budget.samples().find(x=>x.kind==='visitor').notes,0)
	assert.equal(budget.samples().find(x=>x.kind==='fleet').boards,3)
	assert.equal(budget.samples().find(x=>x.kind==='fleet').notes,2)
})
