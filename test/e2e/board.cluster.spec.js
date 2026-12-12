import { test, expect } from '@playwright/test'
import pg from 'pg'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import {
	activityTicker,
	boardCanvas,
	boardNotes,
	createFreshBoard,
	createNoteAt,
	deleteNote,
	dragNote,
	editNote,
	expectCardPresence,
	expectOnline,
	moveBoardCursor,
	notePosition,
	noteWithText,
	openBoard,
	overlayHasInk,
	setNoteColor
} from './board-helpers.js'
import { waitForWS } from './helpers.js'
import { setSessionTenant } from './tenants-helpers.js'
import { connect, visitor } from './visitor-sockets.js'
import { callRpc } from './ws-rpc.js'

const INSTANCE_A = assertSafeE2ETarget(process.env.BASE_URL || 'http://localhost:3091').href.replace(/\/$/, '')
const INSTANCE_B = assertSafeE2ETarget(process.env.INSTANCE_B || 'http://localhost:3092').href.replace(/\/$/, '')

test.skip(!process.env.INSTANCE_B, 'board cluster coverage requires two explicit replica targets')

function watchNotesLoads(page) {
	const calls = { completed: 0 }
	page.on('websocket', socket => {
		const pending = new Set()
		socket.on('framesent', frame => {
			try {
				const message = JSON.parse(frame.payload)
				if (message.rpc === 'boards/notes/notes' && message.stream) pending.add(message.id)
			} catch { /* not a JSON RPC frame */ }
		})
		socket.on('framereceived', frame => {
			try {
				const message = JSON.parse(frame.payload)
				if (message.topic === '__rpc' && pending.has(message.event) && message.data?.ok && Array.isArray(message.data.data)) calls.completed++
			} catch { /* not a JSON RPC frame */ }
		})
	})
	return calls
}

test.describe('cluster: /board/[slug]', () => {
	test('an idle peer paints a cursor before sending its own first move', async ({ browser }) => {
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		try {
			const a = await ctxA.newPage()
			const b = await ctxB.newPage()
			const path = await createFreshBoard(a, `Idle cursor ${Date.now()}`, INSTANCE_A)
			await openBoard(b, `${INSTANCE_B}${path}`)
			await Promise.all([expectOnline(a, 2), expectOnline(b, 2)])
			expect(await overlayHasInk(b, 260, 210)).toBe(false)
			await moveBoardCursor(a, 260, 210)
			await expect.poll(() => overlayHasInk(b, 260, 210), { timeout: 10_000 }).toBe(true)
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})

	test('Acme, Globex, and public visitors share board changes across replicas', async ({ browser }) => {
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const ctxPublic = await browser.newContext({ baseURL: INSTANCE_B })
		const ctxHome = await browser.newContext({ baseURL: INSTANCE_A })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const publicVisitor = await ctxPublic.newPage()
		const home = await ctxHome.newPage()
		const title = `Board cluster ${Date.now()}`
		let path
		try {
			await Promise.all([setSessionTenant(a, 'acme'), setSessionTenant(b, 'globex')])
			path = await createFreshBoard(a, title, INSTANCE_A)
			await Promise.all([
				openBoard(b, `${INSTANCE_B}${path}`),
				home.goto(`${INSTANCE_A}/`)
			])
			await waitForWS(home)
			await Promise.all([expectOnline(a, 2), expectOnline(b, 2), expectCardPresence(home, path, 2)])
			await openBoard(publicVisitor, `${INSTANCE_B}${path}`)

			const note = await createNoteAt(a, 200, 190)
			await editNote(note, 'Cluster board note')
			await expect(noteWithText(b, 'Cluster board note')).toHaveCount(1, { timeout: 15_000 })
			await expect(noteWithText(publicVisitor, 'Cluster board note')).toHaveCount(1, { timeout: 15_000 })
			await setNoteColor(noteWithText(b, 'Cluster board note'), '#e9d5ff')
			await expect.poll(async () => (await notePosition(noteWithText(a, 'Cluster board note'))).background).toMatch(/e9d5ff|rgb\(233,\s*213,\s*255\)/i)
			const before = await notePosition(noteWithText(a, 'Cluster board note'))
			await dragNote(b, noteWithText(b, 'Cluster board note'), 130, 80)
			await expect.poll(async () => (await notePosition(noteWithText(a, 'Cluster board note'))).left).toBeGreaterThan(before.left + 110)

			const renamed = `Cluster renamed ${Date.now()}`
			await b.locator('h1').dblclick()
			const input = b.getByRole('textbox', { name: 'Board name', exact: true })
			await input.fill(renamed)
			await input.press('Enter')
			await expect(a.locator('h1')).toHaveText(renamed, { timeout: 15_000 })
			await a.getByRole('button', { name: 'Set background to Lavender' }).click()
			for (const page of [a, b, publicVisitor]) {
				await expect.poll(() => boardCanvas(page).evaluate((element) => element.style.background)).toMatch(/fdf4ff|rgb\(253,\s*244,\s*255\)/i)
			}

			await moveBoardCursor(a, 260, 210)
			await expect.poll(() => overlayHasInk(b, 260, 210), { timeout: 10_000 }).toBe(true)
			await deleteNote(noteWithText(a, 'Cluster board note'))
			await expect(boardNotes(b)).toHaveCount(0, { timeout: 15_000 })
			await expect(boardNotes(publicVisitor)).toHaveCount(0, { timeout: 15_000 })
			await expect(activityTicker(b)).toContainText('removed a note')

			await ctxPublic.close()
			await ctxB.close()
			await Promise.all([expectOnline(a, 1), expectCardPresence(home, path, 1)])
			await ctxA.close()
			await expectCardPresence(home, path, 0)
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close(), ctxPublic.close(), ctxHome.close()])
		}
	})

	test('a second replica refuses case aliases of a real board and note before mutating or subscribing', async ({ playwright }) => {
		const sockets = []
		try {
			const a = await connect(INSTANCE_A, await visitor(playwright, INSTANCE_A), sockets)
			const b = await connect(INSTANCE_B, await visitor(playwright, INSTANCE_B), sockets)
			// A UUID containing only digits has no case alias.
			const withLetters = async (create, field) => {
				let row
				do { row = await create() } while (!/[a-f]/.test(row[field]))
				return row
			}
			const board = await withLetters(() => callRpc(a.ws, 'boards/createBoard', ['Canonical IDs'], { idempotencyKey: crypto.randomUUID() }), 'board_id')
			const id = board.board_id
			const alias = id.toUpperCase()
			const note = await withLetters(() => callRpc(a.ws, 'boards/notes/createNote', [id, { content: 'Original' }], { idempotencyKey: crypto.randomUUID() }), 'note_id')
			for (const path of ['boards/notes/notes', 'boards/settings/settings', 'boards/activity/activity']) {
				await expect(callRpc(b.ws, path, [alias], { stream: true })).rejects.toMatchObject({ code: 'VALIDATION' })
			}
			await expect(callRpc(b.ws, 'boards/notes/shuffleNotes', [alias])).rejects.toMatchObject({ code: 'VALIDATION' })
			await expect(callRpc(b.ws, 'boards/notes/editNote', [id, note.note_id.toUpperCase(), { content: 'Alias' }])).rejects.toMatchObject({ code: 'VALIDATION' })
			const rows = await callRpc(a.ws, 'boards/notes/notes', [id], { stream: true })
			expect(rows).toContainEqual(expect.objectContaining({ note_id: note.note_id, content: 'Original', x: note.x, y: note.y }))
		} finally {
			for (const socket of sockets) socket.close()
		}
	})

	test('final movement preserves cross-replica edits and cannot publish a deleted note', async ({ playwright }) => {
		const sockets = []
		const db = new pg.Pool({ connectionString: process.env.DATABASE_URL })
		try {
			const a = await connect(INSTANCE_A, await visitor(playwright, INSTANCE_A, { tenant: 'acme' }), sockets)
			const b = await connect(INSTANCE_B, await visitor(playwright, INSTANCE_B, { tenant: 'globex' }), sockets)
			const board = await callRpc(a.ws, 'boards/createBoard', ['Fenced movement'], { idempotencyKey: crypto.randomUUID() })
			const create = content => callRpc(a.ws, 'boards/notes/createNote', [board.board_id, {
				content, x: 100, y: 100, color: '#fef08a'
			}], { idempotencyKey: crypto.randomUUID() })
			const flushed = async (noteId, x) => {
				await expect.poll(async () => (await db.query('SELECT x FROM note WHERE note_id = $1', [noteId])).rows[0]?.x).toBe(x)
			}

			const edited = await create('Original')
			await callRpc(a.ws, 'boards/notes/moveNote', [board.board_id, edited.note_id, 410, 320])
			await flushed(edited.note_id, 410)
			await callRpc(b.ws, 'boards/notes/editNote', [board.board_id, edited.note_id, { content: 'Remote edit' }])
			const finished = await callRpc(a.ws, 'boards/notes/finishNoteMove', [board.board_id, edited.note_id, 420, 330])
			expect(finished).toMatchObject({ content: 'Remote edit', x: 420, y: 330 })
			const afterEdit = await callRpc(b.ws, 'boards/notes/notes', [board.board_id], { stream: true })
			expect(afterEdit).toEqual([expect.objectContaining({ note_id: edited.note_id, content: 'Remote edit', x: 420, y: 330 })])

			const removed = await create('Delete during movement')
			await callRpc(a.ws, 'boards/notes/moveNote', [board.board_id, removed.note_id, 500, 360])
			await flushed(removed.note_id, 500)
			await callRpc(b.ws, 'boards/notes/deleteNote', [board.board_id, removed.note_id])
			await expect(callRpc(a.ws, 'boards/notes/finishNoteMove', [board.board_id, removed.note_id, 510, 370])).rejects.toMatchObject({ code: 'NOT_FOUND' })
			const afterDelete = await callRpc(b.ws, 'boards/notes/notes', [board.board_id], { stream: true })
			expect(afterDelete.some(note => note.note_id === removed.note_id)).toBe(false)
		} finally {
			for (const socket of sockets) socket.close()
			await db.end()
		}
	})

	test('a public observer reconnects to the latest position during an unsettled cross-replica drag', async ({ browser }) => {
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxPublic = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const publicVisitor = await ctxPublic.newPage()
		const loads = watchNotesLoads(publicVisitor)
		const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
		const client = await db.connect()
		let locked = false
		try {
			await setSessionTenant(a, 'acme')
			const path = await createFreshBoard(a, `Reconnect movement ${Date.now()}`, INSTANCE_A)
			await publicVisitor.addInitScript(() => {
				const Native = window.WebSocket
				const sockets = []
				Object.defineProperty(window, '__boardSockets', { value: sockets })
				const Wrapped = function (...args) {
					const socket = new Native(...args)
					sockets.push(socket)
					return socket
				}
				Wrapped.prototype = Native.prototype
				Object.assign(Wrapped, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })
				window.WebSocket = Wrapped
			})
			await openBoard(publicVisitor, `${INSTANCE_B}${path}`)
			const note = await createNoteAt(a, 200, 190, 'Moving while disconnected')
			await expect(noteWithText(publicVisitor, 'Moving while disconnected')).toHaveCount(1)
			const initial = await notePosition(note)
			const { rows } = await client.query('SELECT board_id FROM board WHERE slug = $1', [path.split('/').at(-1)])
			await client.query('BEGIN')
			await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [7319, rows[0].board_id])
			locked = true
			const box = await note.boundingBox()
			if (!box) throw new Error('note has no bounding box')
			const startX = box.x + box.width / 2
			const startY = box.y + box.height / 2
			await a.mouse.move(startX, startY)
			await a.mouse.down()
			await a.mouse.move(startX + 100, startY + 60, { steps: 6 })
			const observer = noteWithText(publicVisitor, 'Moving while disconnected')
			const first = await notePosition(note)
			await expect.poll(async () => (await notePosition(observer)).left).toBe(first.left)

			const socketCount = await publicVisitor.evaluate(() => window.__boardSockets.length)
			const loadCount = loads.completed
			await publicVisitor.evaluate(() => window.__boardSockets.at(-1).close(4000, 'test reconnect'))
			await a.mouse.move(startX + 180, startY + 100, { steps: 6 })
			const expected = await notePosition(note)
			await expect.poll(() => publicVisitor.evaluate(() => window.__boardSockets.length)).toBeGreaterThan(socketCount)
			await waitForWS(publicVisitor)
			await expect.poll(() => loads.completed).toBeGreaterThan(loadCount)
			const rehydrated = await notePosition(observer)
			expect(rehydrated.left).toBe(initial.left)
			expect(rehydrated.top).toBe(initial.top)
			await client.query('ROLLBACK')
			locked = false
			await expect.poll(async () => (await notePosition(observer)).left, { timeout: 15_000 }).toBe(expected.left)
			await expect.poll(async () => (await notePosition(observer)).top).toBe(expected.top)
			await a.mouse.up()
		} finally {
			if (locked) await client.query('ROLLBACK').catch(() => {})
			client.release()
			await db.end()
			await Promise.allSettled([ctxA.close(), ctxPublic.close()])
		}
	})
})
