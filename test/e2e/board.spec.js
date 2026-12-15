import { test, expect } from '@playwright/test'
import pg from 'pg'
import {
	activityTicker,
	boardCanvas,
	boardNotes,
	clickFabAction,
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
	positions,
	setNoteColor
} from './board-helpers.js'
import { dismissConfirmation, expectTouchTarget, openTouchPage, waitForWS } from './helpers.js'
import { captureAttachedTopics, setSessionTenant } from './tenants-helpers.js'

test.describe.configure({ mode: 'serial' })

function watchFinishCalls(page) {
	const calls = { sent: 0, completed: 0, focused: 0 }
	page.on('websocket', socket => {
		const finishCalls = new Set()
		socket.on('framesent', frame => {
			try {
				const message = JSON.parse(frame.payload)
				if (message.rpc === 'boards/notes/focusNote') calls.focused++
				if (message.rpc === 'boards/notes/finishNoteMove') {
					finishCalls.add(message.id)
					calls.sent++
				}
			} catch { /* not a JSON RPC frame */ }
		})
		socket.on('framereceived', frame => {
			try {
				const message = JSON.parse(frame.payload)
				if (message.topic === '__rpc' && finishCalls.has(message.event) && message.data?.ok) calls.completed++
			} catch { /* not a JSON RPC frame */ }
		})
	})
	return calls
}

function watchCreateNote(page) {
	const calls = { sent: 0 }
	page.on('websocket', socket => {
		socket.on('framesent', frame => {
			try {
				if (JSON.parse(frame.payload).rpc === 'boards/notes/createNote') calls.sent++
			} catch { /* not a JSON RPC frame */ }
		})
	})
	return calls
}

// Safari and Firefox on macOS do not focus a button that is pressed: an
// unprevented mousedown on it moves focus to the nearest focusable ancestor,
// or clears focus when there is none. Chromium focuses the button instead,
// so reproduce the other behaviour after the page's own handlers have run.
async function emulateUnfocusedButtonPress(page) {
	await page.evaluate(() => {
		window.addEventListener('mousedown', event => {
			const button = event.target instanceof Element ? event.target.closest('button') : null
			if (!button || event.defaultPrevented) return
			event.preventDefault()
			const host = button.parentElement?.closest('[tabindex], a[href], input, select, textarea')
			if (host instanceof HTMLElement) host.focus()
			else if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
		})
	})
}

test.describe('/board/[slug]', () => {
	test('a refused notes load counts down, shows unrelated retry messages and recovers on demand', async ({ page }) => {
		await createFreshBoard(page, `Notes retry ${Date.now()}`)
		const failures = [
			{ code: 'RATE_LIMITED', error: 'Retry in 2s', retryAfter: 2000 },
			{ code: 'INTERNAL_ERROR', error: 'Notes unavailable. Retry later.' }
		]
		await page.routeWebSocket(/\/ws(\?|$)/, socket => {
			const server = socket.connectToServer()
			socket.onMessage(payload => {
				if (!failures.length || !String(payload).includes('"boards/notes/notes"')) return server.send(payload)
				const frame = JSON.parse(String(payload))
				const request = (frame.batch ?? [frame]).find(item => item.rpc === 'boards/notes/notes' && item.stream)
				if (!request) return server.send(payload)
				if (frame.batch) {
					frame.batch = frame.batch.filter(item => item !== request)
					if (frame.batch.length) server.send(JSON.stringify(frame))
				}
				socket.send(JSON.stringify({
					topic: '__rpc', event: request.id, data: { id: request.id, ok: false, ...failures.shift() }
				}))
			})
		})
		await page.reload()
		const countdown = page.getByTestId('board-notes-countdown')
		const error = page.getByTestId('board-notes-error')
		const retry = error.getByRole('button', { name: 'Retry', exact: true })
		await expect(countdown).toContainText(/Retry in [12]s/)
		await expect(page.getByRole('main').locator('.loading-spinner')).toHaveCount(0)
		await expect(error).toContainText('Too many requests.')
		await expect(countdown).toHaveCount(0)
		await retry.click()
		await expect(error).toContainText('Notes unavailable. Retry later.')
		await expect(countdown).toHaveCount(0)
		await retry.click()
		await expect(page.getByTestId('board-workspace')).toBeVisible()
		await expect(error).toHaveCount(0)
	})

	test('fresh board renders every header, canvas, presence, activity, and FAB control', async ({ page }) => {
		const title = `Board surface ${Date.now()}`
		const path = await createFreshBoard(page, title)
		expect(path).toBe('/board/' + title.toLowerCase().replaceAll(' ', '-'))
		await expect(page.getByRole('main')).toHaveCount(1)
		await expect(page.getByRole('button', { name: 'Connection status: Live updates connected' })).toBeVisible()
		await expect(page.locator('h1')).toHaveText(title)
		await expectOnline(page, 1)
		await expect(boardNotes(page)).toHaveCount(0)
		await expect(page.getByText(/Double-(click|tap) anywhere to add a note/)).toBeVisible()
		await expect(activityTicker(page)).toContainText('No recent edits')
		await expect(page.getByRole('group', { name: 'Shared board background' }).getByRole('button')).toHaveCount(6)
		await expect(page.getByText('Board background', { exact: true })).toBeVisible()
		await expect(page.getByText('Default note color', { exact: true }).filter({ visible: true })).toBeVisible()
		const fab = page.getByRole('button', { name: 'Arrange board' })
		await expect(fab).toBeVisible()

		await fab.press('Enter')
		for (const label of ['Tidy z-order', 'Re-arrange by color', 'Shuffle notes', 'Group by author']) {
			await expect(page.getByRole('button', { name: label })).toBeVisible()
		}
		await page.getByRole('button', { name: 'Close arrangement actions' }).click()
		await expect(fab).toHaveAttribute('aria-expanded', 'false')
		await expect(fab).toBeFocused()

		await page.locator('a[href="/"]').first().click()
		await page.waitForURL(/\/$/)
	})

	test('a repeated board title keeps a recognizable URL and gets a unique suffix', async ({ page }) => {
		const stamp = Date.now()
		const title = `Gr\u00f6\u00dfe ${stamp}`
		const path = await createFreshBoard(page, title)
		expect(path).toBe('/board/grosse-' + stamp)
		const second = await createFreshBoard(page, title)
		expect(second).toMatch(new RegExp('^' + path + '-[a-f0-9]{8}$'))
	})

	test('a double-click leaves the caret in the note, so the next keystroke lands', async ({ page }) => {
		await createFreshBoard(page, `Board focus ${Date.now()}`)
		const box = await boardCanvas(page).boundingBox()
		await page.mouse.dblclick(box.x + 200, box.y + 200)
		const editor = page.getByRole('textbox', { name: 'New note text' })
		await expect(editor).toBeFocused()
		await expect(boardNotes(page)).toHaveCount(0)
		await page.keyboard.type('straight after the double-click')
		await expect(editor).toHaveValue('straight after the double-click')
		await editor.blur()
		const note = boardNotes(page).first()
		await expect(note.locator('p')).toHaveText('straight after the double-click')
		await note.dblclick({ force: true })
		const textarea = note.getByRole('textbox', { name: 'Edit note text' })
		await expect(textarea).toBeFocused()
		await page.keyboard.type('!')
		await expect(textarea).toHaveValue('straight after the double-click!')
		await textarea.press('Escape')
		await expect(note.locator('p')).toHaveText('straight after the double-click')
		await expect(note).toBeFocused()
	})

	test('blank and cancelled drafts never become shared notes', async ({ page }) => {
		await createFreshBoard(page, `Board drafts ${Date.now()}`)
		const add = page.getByRole('button', { name: 'Add note' })
		const draft = page.getByRole('textbox', { name: 'New note text' })
		await add.click()
		await expect(draft).toBeFocused()
		await draft.fill('   ')
		await draft.blur()
		await expect(draft).toHaveCount(0)
		await add.click()
		await draft.fill('private draft')
		await draft.press('Escape')
		await expect(add).toBeFocused()
		await expect(boardNotes(page)).toHaveCount(0)
		await page.reload()
		await expect(boardCanvas(page)).toBeVisible()
		await expect(boardNotes(page)).toHaveCount(0)
	})

	test('Cancel discards the draft by pointer and by keyboard without publishing it', async ({ page }) => {
		const creates = watchCreateNote(page)
		await createFreshBoard(page, `Board cancel ${Date.now()}`)
		const add = page.getByRole('button', { name: 'Add note' })
		const draft = page.getByRole('textbox', { name: 'New note text' })
		await add.click()
		await draft.fill('cancelled by pointer')
		await page.getByRole('button', { name: 'Cancel', exact: true }).click()
		await expect(draft).toHaveCount(0)
		await expect(add).toBeFocused()

		await add.click()
		await draft.fill('cancelled by keyboard')
		await page.keyboard.press('Tab')
		await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
		await page.keyboard.press('Enter')
		await expect(draft).toHaveCount(0)
		await expect(add).toBeFocused()

		await page.reload()
		await expect(boardCanvas(page)).toBeVisible()
		await expect(boardNotes(page)).toHaveCount(0)
		expect(creates.sent).toBe(0)
	})

	test('Cancel and Save keep their meaning where a pressed button does not take focus', async ({ page }) => {
		const creates = watchCreateNote(page)
		await createFreshBoard(page, `Board unfocused press ${Date.now()}`)
		await emulateUnfocusedButtonPress(page)
		const add = page.getByRole('button', { name: 'Add note' })
		const draft = page.getByRole('textbox', { name: 'New note text' })
		await add.click()
		await draft.fill('must stay private')
		await page.getByRole('button', { name: 'Cancel', exact: true }).click()
		await expect(draft).toHaveCount(0)
		expect(creates.sent).toBe(0)
		await expect(boardNotes(page)).toHaveCount(0)
		await expect(add).toBeFocused()

		await add.click()
		await draft.fill('saved from the button')
		await page.getByRole('button', { name: 'Save note' }).click()
		await expect(draft).toHaveCount(0)
		await expect(add).toBeFocused()
		await expect(noteWithText(page, 'saved from the button')).toHaveCount(1)

		await page.reload()
		await expect(boardCanvas(page)).toBeVisible()
		await expect(noteWithText(page, 'saved from the button')).toHaveCount(1)
		await expect(boardNotes(page)).toHaveCount(1)
		expect(creates.sent).toBe(1)
	})

	test('large boards keep the active note mounted and scroll to distant notes', async ({ page }) => {
		test.skip(process.env.LOCAL_E2E !== '1', 'uses the disposable local PostgreSQL harness')
		const path = await createFreshBoard(page, `Large board ${Date.now()}`)
		const url = new URL(process.env.DATABASE_URL)
		expect(['127.0.0.1', 'localhost', '[::1]']).toContain(url.hostname)
		const db = new pg.Pool({ connectionString: url.href })
		try {
			await db.query(`
				INSERT INTO note (board_id, content, x, y, color, creator_name, z_index, capacity_owner, created_at)
				SELECT board_id, 'Grid note ' || i || CASE WHEN i = 1 THEN repeat(' long text', 150) ELSE '' END,
				       50 + (CASE WHEN i = 1 THEN 15 ELSE i % 16 END) * 250,
				       50 + (CASE WHEN i = 1 THEN 7 ELSE i / 16 END) * 250,
				       '#fef08a', 'Visitor', i, capacity_owner, now() + i * interval '1 millisecond'
				FROM board, generate_series(0, 127) i WHERE slug = $1
			`, [path.split('/').at(-1)])
			await page.goto('/')
			await openBoard(page, path)
			const canvas = boardCanvas(page)
			const first = boardNotes(page).filter({ has: page.getByText('Grid note 0', { exact: true }) })
			const last = noteWithText(page, 'Grid note 127')
			await expect(first).toHaveCount(1)
			await expect(last).toHaveCount(0)

			const second = boardNotes(page).filter({ hasText: 'Grid note 1 long text' })
			await expect(second).toHaveCount(0)
			await first.getByRole('button', { name: 'Delete note' }).focus()
			await page.keyboard.press('Tab')
			await expect(second).toBeFocused()
			await expect(second).toBeInViewport()
			await page.keyboard.press('Shift+Tab')
			await expect(first.getByRole('button', { name: 'Delete note' })).toBeFocused()
			await expect(first).toBeInViewport()

			await first.focus()
			await first.press('F2')
			const editor = page.getByRole('textbox', { name: 'Edit note text' })
			await expect(editor).toBeFocused()
			// WebKit can scroll a newly focused editor back into view on the next
			// animation frame; re-apply the scroll until the distant note settles.
			await expect.poll(async () => {
				await canvas.evaluate(node => node.scrollTo(node.scrollWidth, node.scrollHeight))
				return last.isVisible()
			}).toBe(true)
			await expect(last).toBeInViewport()
			await expect(editor).toBeFocused()
			await editor.blur()
			await expect(editor).toHaveCount(0)
			await expect(first).toHaveCount(0)

			await last.focus()
			await expect.poll(async () => {
				await canvas.evaluate(node => node.scrollTo(0, 0))
				return first.isVisible()
			}).toBe(true)
			await expect(first).toBeInViewport()
			await expect(last).toBeFocused()
			await last.blur()
			await expect(last).toHaveCount(0)

			const box = await first.boundingBox()
			await page.mouse.move(box.x + 30, box.y + 30)
			await page.mouse.down()
			await page.mouse.move(box.x + 85, box.y + 63, { steps: 4 })
			await expect.poll(() => first.evaluate(node => [node.style.left, node.style.top,
				new DOMMatrixReadOnly(getComputedStyle(node).transform).m41])).toEqual(['50px', '50px', 55])
			const scroll = await canvas.evaluate(node => {
				node.scrollTo(node.scrollWidth, node.scrollHeight)
				return { x: node.scrollLeft, y: node.scrollTop }
			})
			await expect(last).toBeInViewport()
			await expect(first).toHaveCount(1)
			await page.mouse.up()
			await expect.poll(() => first.evaluate(node => [node.style.left, node.style.top, node.style.transform]))
				.toEqual([`${105 + scroll.x}px`, `${83 + scroll.y}px`, ''])
		} finally {
			try { await db.query('DELETE FROM board WHERE slug = $1', [path.split('/').at(-1)]) }
			finally { await db.end() }
		}
	})

	test('note CRUD, color, focus z-order, drag, activity, and persistence have real outcomes', async ({ page }) => {
		await createFreshBoard(page, `Board CRUD ${Date.now()}`)
		const alpha = await createNoteAt(page, 120, 150)
		await expect(alpha.locator('p')).toHaveText('Note')
		await expect(alpha.locator('span.truncate')).not.toHaveText('')
		await expect(activityTicker(page)).toContainText('added a note')
		await editNote(alpha, 'Alpha note')
		await expect(activityTicker(page)).toContainText('edited a note')
		await setNoteColor(alpha, '#bbf7d0')
		await expect(activityTicker(page)).toContainText('recolored a note')

		const beta = await createNoteAt(page, 480, 170)
		await editNote(beta, 'Beta note')
		const betaZ = (await notePosition(beta)).z
		await alpha.click({ force: true })
		await expect.poll(async () => (await notePosition(alpha)).z).toBeGreaterThan(betaZ)

		const beforeDrag = await notePosition(alpha)
		const afterDrag = await dragNote(page, alpha, 140, 90)
		expect(afterDrag.left).toBeGreaterThan(beforeDrag.left + 120)
		expect(afterDrag.top).toBeGreaterThan(beforeDrag.top + 70)

		await page.reload()
		await waitForWS(page)
		await expect(noteWithText(page, 'Alpha note')).toHaveCount(1, { timeout: 15_000 })
		await expect(noteWithText(page, 'Beta note')).toHaveCount(1)
		const persisted = await notePosition(noteWithText(page, 'Alpha note'))
		expect(persisted.left).toBe(afterDrag.left)
		expect(persisted.top).toBe(afterDrag.top)
		expect(persisted.background).toMatch(/bbf7d0|rgb\(187,\s*247,\s*208\)/i)

		await deleteNote(noteWithText(page, 'Beta note'))
		await expect(boardNotes(page)).toHaveCount(1)
		await expect(activityTicker(page)).toContainText('removed a note')
	})

	test('pointer cancellation and lost capture finish the latest position', async ({ page }) => {
		const calls = watchFinishCalls(page)
		for (const eventName of ['pointercancel', 'lostpointercapture']) {
			await createFreshBoard(page, `Finish ${eventName} ${Date.now()}`)
			const note = await createNoteAt(page, 180, 180)
			const box = await note.boundingBox()
			if (!box) throw new Error('note has no bounding box')
			const x = box.x + box.width / 2
			const y = box.y + box.height / 2
			const before = await notePosition(note)
			await page.mouse.move(x, y)
			await page.mouse.down()
			await page.mouse.move(x + 130, y + 70, { steps: 6 })
			// WebKit applies the final pointermove transform on the next frame.
			await expect.poll(async () => (await notePosition(note)).left).toBeGreaterThanOrEqual(before.left + 125)
			const expected = await notePosition(note)
			await note.dispatchEvent(eventName, { pointerId: 1 })
			await page.mouse.up()
			await expect.poll(() => calls.completed).toBe(eventName === 'pointercancel' ? 1 : 2)
			await page.reload()
			await waitForWS(page)
			const persisted = await notePosition(boardNotes(page).first())
			expect(persisted.left).toBe(expected.left)
			expect(persisted.top).toBe(expected.top)
		}
	})

	test('a later drag completion coalesces behind a blocked first finish', async ({ page }) => {
		test.skip(process.env.LOCAL_E2E !== '1', 'requires direct access to the local PostgreSQL lock')
		const calls = watchFinishCalls(page)
		const path = await createFreshBoard(page, `Queued completion ${Date.now()}`)
		const note = await createNoteAt(page, 180, 180)
		const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
		const client = await db.connect()
		try {
			const { rows } = await client.query('SELECT board_id FROM board WHERE slug = $1', [path.split('/').at(-1)])
			const boardId = rows[0].board_id
			const box = await note.boundingBox()
			if (!box) throw new Error('note has no bounding box')
			const x = box.x + box.width / 2
			const y = box.y + box.height / 2
			await page.mouse.move(x, y)
			await page.mouse.down()
			await page.mouse.move(x + 110, y + 60, { steps: 6 })
			await client.query('BEGIN')
			await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [7319, boardId])
			await page.mouse.up()
			await expect.poll(() => calls.sent).toBe(1)

			const beforeSecond = await notePosition(note)
			await page.mouse.move(x + 110, y + 60)
			await page.mouse.down()
			await page.mouse.move(x + 220, y + 120, { steps: 6 })
			await expect.poll(async () => (await notePosition(note)).left).toBeGreaterThanOrEqual(beforeSecond.left + 105)
			const expected = await notePosition(note)
			await page.mouse.up()
			await client.query('ROLLBACK')
			await expect.poll(() => calls.completed, { timeout: 15_000 }).toBe(2)
			await page.reload()
			await waitForWS(page)
			const persisted = await notePosition(boardNotes(page).first())
			expect(persisted.left).toBe(expected.left)
			expect(persisted.top).toBe(expected.top)
		} finally {
			await client.query('ROLLBACK').catch(() => {})
			client.release()
			await db.end()
		}
	})

	test('Acme, Globex, and public visitors share live notes, arrangements, and board presence', async ({ browser }) => {
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const ctxPublic = await browser.newContext()
		try {
			const a = await ctxA.newPage()
			const b = await ctxB.newPage()
			const publicPage = await ctxPublic.newPage()
			await setSessionTenant(a, 'acme')
			await setSessionTenant(b, 'globex')
			const attachedA = captureAttachedTopics(a)
			const attachedB = captureAttachedTopics(b)
			const attachedPublic = captureAttachedTopics(publicPage)
			const title = `Shared board ${Date.now()}`
			await publicPage.goto('/')
			await waitForWS(publicPage)
			// A nonempty board list confirms the live stream loaded before creation.
			await expect(publicPage.locator('a.card[href^="/board/"]').first()).toBeVisible()
			const path = await createFreshBoard(a, title)
			await expectCardPresence(publicPage, path, 1)
			await Promise.all([openBoard(b, path), openBoard(publicPage, path)])
			for (const [prefix, attached] of [['@t/acme/', attachedA], ['@t/globex/', attachedB], ['', attachedPublic]]) {
				await expect.poll(() => attached.some((topic) => topic.startsWith(`${prefix}board:`) && topic.endsWith(':notes'))).toBe(true)
			}
			await Promise.all([a, b, publicPage].map((page) => expectOnline(page, 3)))
			const note = await createNoteAt(a, 100, 120)
			await editNote(note, 'Edited by Acme')
			await expect(noteWithText(b, 'Edited by Acme')).toHaveCount(1)
			await expect(noteWithText(publicPage, 'Edited by Acme')).toHaveCount(1)
			await editNote(boardNotes(b).first(), 'Edited by Globex')
			await expect(noteWithText(a, 'Edited by Globex')).toHaveCount(1)
			await expect(noteWithText(publicPage, 'Edited by Globex')).toHaveCount(1)
			await clickFabAction(a, 'Re-arrange by color')
			for (const page of [a, b, publicPage]) {
				await expect(activityTicker(page)).toContainText('rearranged the board')
				await expect.poll(() => positions(page)).toEqual([{ left: 40, top: 40, z: 0 }])
			}
			await moveBoardCursor(a, 220, 180)
			await expect.poll(() => overlayHasInk(b, 220, 180)).toBe(true)
			await expect.poll(() => overlayHasInk(publicPage, 220, 180)).toBe(true)
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close(), ctxPublic.close()])
		}
	})

	test('all four arrangement actions produce bounded deterministic layouts and the menu closes', async ({ page }) => {
		const calls = watchFinishCalls(page)
		await createFreshBoard(page, `Board arrange ${Date.now()}`)
		const a = await createNoteAt(page, 100, 120)
		await editNote(a, 'Arrange A')
		const b = await createNoteAt(page, 500, 120)
		await editNote(b, 'Arrange B')
		const c = await createNoteAt(page, 100, 400)
		await editNote(c, 'Arrange C')
		await setNoteColor(b, '#bbf7d0')
		await setNoteColor(c, '#bbf7d0')

		await clickFabAction(page, 'Re-arrange by color')
		await expect.poll(() => positions(page)).toEqual([
			{ left: 40, top: 40, z: 0 },
			{ left: 300, top: 40, z: 1 },
			{ left: 304, top: 75, z: 2 }
		])
		await expect(activityTicker(page)).toContainText('rearranged the board')

		const before = { ...calls }
		await noteWithText(page, 'Arrange C').click({ force: true })
		await expect.poll(() => calls.completed).toBeGreaterThan(before.completed)
		expect(calls.focused).toBe(before.focused)
		await noteWithText(page, 'Arrange A').click({ force: true })
		await expect.poll(async () => (await notePosition(noteWithText(page, 'Arrange A'))).z).toBeGreaterThan(2)
		await clickFabAction(page, 'Tidy z-order')
		await expect.poll(() => positions(page)).toEqual([
			{ left: 40, top: 40, z: 0 },
			{ left: 300, top: 40, z: 1 },
			{ left: 304, top: 75, z: 2 }
		])
		await expect(activityTicker(page)).toContainText('tidied the board')

		const beforeShuffle = await positions(page)
		const fab = page.getByRole('button', { name: 'Arrange board' })
		await fab.click()
		await dismissConfirmation(page.getByRole('button', { name: 'Shuffle notes' }))
		await expect.poll(() => positions(page)).toEqual(beforeShuffle)
		await expect(activityTicker(page)).not.toContainText('shuffled the board')
		await page.keyboard.press('Escape')
		await clickFabAction(page, 'Shuffle notes')
		await expect.poll(async () => JSON.stringify(await positions(page))).not.toBe(JSON.stringify(beforeShuffle))
		const shuffled = await positions(page)
		for (const position of shuffled) {
			expect(position.left).toBeGreaterThanOrEqual(40)
			expect(position.left).toBeLessThan(760)
			expect(position.top).toBeGreaterThanOrEqual(40)
			expect(position.top).toBeLessThan(560)
		}
		expect(shuffled.map(({ z }) => z).sort()).toEqual([0, 1, 2])
		const bounds = await boardNotes(page).evaluateAll(nodes => nodes.map(node => {
			const { left, right, top, bottom } = node.getBoundingClientRect()
			return { left, right, top, bottom }
		}))
		for (const [i, a] of bounds.entries()) {
			for (const b of bounds.slice(i + 1)) expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top).toBe(true)
		}
		await expect(activityTicker(page)).toContainText('shuffled the board')

		await clickFabAction(page, 'Group by author')
		await expect.poll(() => positions(page)).toEqual([
			{ left: 40, top: 40, z: 0 },
			{ left: 44, top: 75, z: 1 },
			{ left: 48, top: 110, z: 2 }
		])
		await expect(activityTicker(page)).toContainText('grouped notes by author')
		await fab.click()
		await page.getByRole('button', { name: 'Close arrangement actions' }).click()
		await expect(fab).toHaveAttribute('aria-expanded', 'false')
	})

	test('two tabs sync notes/settings/cursors and home presence returns exactly to zero', async ({ browser }) => {
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const ctxHome = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const home = await ctxHome.newPage()
		const title = `Board realtime ${Date.now()}`
		let path
		try {
			path = await createFreshBoard(a, title)
			await Promise.all([openBoard(b, path), home.goto('/')])
			await waitForWS(home)
			await Promise.all([expectOnline(a, 2), expectOnline(b, 2), expectCardPresence(home, path, 2)])

			const noteA = await createNoteAt(a, 180, 180)
			await editNote(noteA, 'Shared note')
			await expect(noteWithText(b, 'Shared note')).toHaveCount(1, { timeout: 15_000 })
			await editNote(boardNotes(b).first(), 'Edited remotely')
			await expect(noteWithText(a, 'Edited remotely')).toHaveCount(1, { timeout: 15_000 })
			await setNoteColor(noteWithText(b, 'Edited remotely'), '#bfdbfe')
			await expect.poll(async () => (await notePosition(noteWithText(a, 'Edited remotely'))).background).toMatch(/bfdbfe|rgb\(191,\s*219,\s*254\)/i)

			const beforeRemoteDrag = await notePosition(noteWithText(a, 'Edited remotely'))
			await dragNote(b, noteWithText(b, 'Edited remotely'), 120, 70)
			await expect.poll(async () => (await notePosition(noteWithText(a, 'Edited remotely'))).left).toBeGreaterThan(beforeRemoteDrag.left + 100)

			const renamed = `Renamed realtime ${Date.now()}`
			await a.locator('h1').dblclick()
			const titleInput = a.getByRole('textbox', { name: 'Board name', exact: true })
			await titleInput.fill(renamed)
			await titleInput.press('Enter')
			await Promise.all([
				expect(a.locator('h1')).toHaveText(renamed),
				expect(b.locator('h1')).toHaveText(renamed, { timeout: 15_000 })
			])
			await b.getByRole('button', { name: 'Set background to Sky' }).click()
			for (const page of [a, b]) {
				await expect.poll(() => boardCanvas(page).evaluate((element) => element.style.background)).toMatch(/eff6ff|rgb\(239,\s*246,\s*255\)/i)
			}

			await moveBoardCursor(a, 220, 180)
			await expect.poll(() => overlayHasInk(b, 220, 180), { timeout: 10_000 }).toBe(true)
			await deleteNote(noteWithText(b, 'Edited remotely'))
			await expect(boardNotes(a)).toHaveCount(0, { timeout: 15_000 })
			await expect(activityTicker(a)).toContainText('removed a note')

			await ctxB.close()
			await Promise.all([expectOnline(a, 1), expectCardPresence(home, path, 1)])
			await ctxA.close()
			await expectCardPresence(home, path, 0)
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close(), ctxHome.close()])
		}
	})

	test('primary controls meet the 44px floor on a coarse-pointer rung', async ({ browser }) => {
		const { context, page } = await openTouchPage(browser)
		try {
			await createFreshBoard(page, `Board touch ${Date.now()}`)
			// Low enough on the canvas that the upward-growing color grid stays unclipped.
			const note = await createNoteAt(page, 120, 300)
			await expectTouchTarget(note.getByLabel('Pick color'))
			await expectTouchTarget(note.getByLabel('Delete note'))
			await note.getByLabel('Pick color').tap()
			const dots = note.getByLabel(/Set color to #/)
			await expect(dots).toHaveCount(6)
			for (const dot of await dots.all()) await expectTouchTarget(dot)
			// The background swatches only exist from the sm breakpoint up: re-rung
			// as a coarse-pointer tablet and measure all six.
			await page.setViewportSize({ width: 834, height: 1194 })
			const swatches = page.getByRole('button', { name: /^Set background to / })
			await expect(swatches).toHaveCount(6)
			for (const swatch of await swatches.all()) await expectTouchTarget(swatch)
		} finally {
			await context.close()
		}
	})
})
