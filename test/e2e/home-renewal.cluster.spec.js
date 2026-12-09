import { test, expect } from '@playwright/test'
import pg from 'pg'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { boardNotes, createNoteAt, editNote, expectOnline, openBoard } from './board-helpers.js'
import { createBoardFromHome, expectBoardPresence, navigateHome, openHome } from './home-helpers.js'
import { applyWireFrame, createWireRecord } from './wire-report.js'

const originA = assertSafeE2ETarget(process.env.BASE_URL || 'http://localhost:3091').origin
const originB = assertSafeE2ETarget(process.env.INSTANCE_B || 'http://localhost:3092').origin

// Forward the real server traffic and keep one record per accepted socket so
// a subscription made before disconnection cannot satisfy a reconnect check.
async function observeGallery(page) {
	const connections = []
	let offline = false
	let interrupt
	await page.routeWebSocket(/\/ws(\?|$)/, socket => {
		if (offline) {
			socket.close({ code: 1012, reason: 'Connection interrupted' })
			return
		}
		const server = socket.connectToServer()
		const wire = createWireRecord()
		const connection = { wire, closed: false }
		connections.push(connection)
		socket.onClose(() => { connection.closed = true; server.close() })
		server.onClose(() => { connection.closed = true; socket.close() })
		function record(direction, payload) {
			let frame = null
			try { frame = JSON.parse(String(payload)) } catch { /* binary frame */ }
			applyWireFrame(wire, direction, frame, performance.now())
		}
		socket.onMessage(payload => { record('out', payload); server.send(payload) })
		server.onMessage(payload => { record('in', payload); socket.send(payload) })
		interrupt = () => {
			expect(connection.closed).toBe(false)
			offline = true
			connection.closed = true
			socket.close({ code: 1012, reason: 'Connection interrupted' })
			server.close()
		}
	})
	return { connections, interrupt: () => interrupt(), resume: () => { offline = false } }
}

test('home counts survive repeated leases and recover a missed departure', async ({ browser }) => {
	test.skip(process.env.LOCAL_E2E !== '1' || !process.env.INSTANCE_B, 'requires the isolated two-replica gallery')
	test.setTimeout(240_000)
	const a = await browser.newPage({ baseURL: originA })
	const b = await browser.newPage({ baseURL: originB })
	const home = await browser.newPage({ baseURL: originB })
	const database = new URL(process.env.DATABASE_URL)
	expect(['127.0.0.1', 'localhost', '[::1]']).toContain(database.hostname)
	let path
	try {
		const observer = await observeGallery(home)
		await Promise.all([openHome(a), openHome(home)])
		path = await createBoardFromHome(a, `Gallery renewal ${Date.now()}`)
		await expectBoardPresence(home, path, 1)
		async function joinPeer() {
			const { wire } = observer.connections.at(-1)
			const deliveries = () => wire.deliveries.get('gallery:boards')?.count ?? 0
			const before = deliveries()
			await openBoard(b, path)
			await expectBoardPresence(home, path, 2)
			await expect.poll(deliveries, { message: 'observer recorded the 1 to 2 occupancy change' }).toBeGreaterThan(before)
		}
		await joinPeer()
		const globalCount = home.locator('.navbar-end').getByText(/^3 online$/)
		await expect(globalCount).toBeVisible()
		const doc = await home.evaluate(() => performance.timeOrigin)
		const first = await createNoteAt(a, 200, 150, 'Initial note')
		const second = boardNotes(b).first()
		await expect(second.locator('p')).toHaveText('Initial note')

		let edits = 0
		async function exerciseBoard() {
			const connection = observer.connections.at(-1)
			const deliveries = () => connection.wire.deliveries.get('gallery:boards')?.count ?? 0
			const before = deliveries()
			// Both clients stay on the board through a full 45-second membership
			// lease. Note updates must not rebroadcast an unchanged board count.
			const until = performance.now() + 61_000
			do {
				for (const [writer, peer] of [[first, second], [second, first]]) {
					const text = `Shared change ${++edits}`
					await editNote(writer, text)
					await expect(peer.locator('p')).toHaveText(text)
				}
				await expectBoardPresence(home, path, 2)
				await expect(globalCount).toBeVisible()
				await home.waitForTimeout(Math.min(5000, Math.max(0, until - performance.now())))
			} while (performance.now() < until)
			await expectBoardPresence(home, path, 2)
			expect(connection.closed).toBe(false)
			expect(observer.connections.at(-1)).toBe(connection)
			expect(deliveries() - before, 'at most one initial snapshot during unchanged membership').toBeLessThanOrEqual(1)
		}
		await exerciseBoard()

		observer.interrupt()
		await expect(home.getByRole('button', { name: 'Connection status: Live updates connected' })).toHaveCount(0)
		await navigateHome(b)
		await expectOnline(a, 1)
		await expectBoardPresence(b, path, 1)
		observer.resume()
		await expect.poll(() => observer.connections.length).toBe(2)
		await expectBoardPresence(home, path, 1)
		expect(await home.evaluate(() => performance.timeOrigin)).toBe(doc)
		await joinPeer()
		await exerciseBoard()

		await navigateHome(a)
		await expectBoardPresence(home, path, 1)
		await navigateHome(b)
		await expectBoardPresence(home, path, 0)
		expect(observer.connections).toHaveLength(2)
		for (const { wire } of observer.connections) {
			for (const rpc of ['gallery/onlineCount', 'gallery/boardCounts']) {
				expect(wire.rpcs.filter(call => call.rpc === rpc && call.stream && call.ok)).toHaveLength(1)
			}
			expect(wire.overflowed).toBe(false)
			expect(wire.rpcs.some(call => call.rpc === 'boards/cursors/observeBoard' || call.rpc === 'gallery/recipients')).toBe(false)
			expect([...wire.deliveries.keys()].some(topic => topic.startsWith('__presence:global') || topic.startsWith('__presence:board:'))).toBe(false)
		}
	} finally {
		await Promise.allSettled([a.close(), b.close(), home.close()])
		if (path) {
			const db = new pg.Pool({ connectionString: database.href, max: 1 })
			try { await db.query('DELETE FROM board WHERE slug = $1', [path.split('/').at(-1)]) }
			finally { await db.end() }
		}
	}
})
