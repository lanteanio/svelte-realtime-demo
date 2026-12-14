import { test, expect } from '@playwright/test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createRateLimit } from 'svelte-adapter-uws-extensions/redis/ratelimit'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { DOCUMENT_BYTE_BUDGET, documentBudgetKey } from '../../src/lib/server/document-limits.js'
import { rpcBudgetKey } from '../../src/lib/server/rpc-budget-key.js'
import { connect, visitor } from './visitor-sockets.js'
import { callRpc } from './ws-rpc.js'
import {
	addCard,
	assertColumnCount,
	cancelDeleteCard,
	card,
	cardTitle,
	columnCardIds,
	deleteCard,
	exposeKanbanDoc,
	removeCardFixture,
	moveCard,
	openKanban,
	renameCard,
	undoDeleteCard,
	undoToast,
	waitForCard,
	waitInColumn,
	writeCardThroughReplica
} from './kanban-helpers.js'
import { confirmAndClick, expectTouchTarget, openTouchPage, refuseRpc } from './helpers.js'

test.describe.configure({ mode: 'serial' })

test.describe('/demos/kanban', () => {
	test('a refused delete drops only its own undo and a refused restore stays retryable', async ({ playwright, browser, page, baseURL }) => {
		test.skip(process.env.LOCAL_E2E !== '1' || !process.env.REDIS_URL, 'uses disposable local Redis')
		test.setTimeout(60_000)
		const origin = assertSafeE2ETarget(baseURL).origin
		expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(process.env.REDIS_URL).hostname)
		const client = createRedisClient({ url: process.env.REDIS_URL })
		const limiter = createRateLimit(client, {
			...DOCUMENT_BYTE_BUDGET, tenant: () => null, keyBy: ws => documentBudgetKey(rpcBudgetKey(ws))
		})
		const peer = await browser.newPage({ baseURL })
		const sockets = []
		const ids = []
		try {
			const cookie = await visitor(playwright, origin)
			await page.context().addCookies([{ name: 'identity', value: cookie.split('=')[1], url: origin }])
			const { ws } = await connect(origin, cookie, sockets)
			const user = await callRpc(ws, 'demos/chaos/myChaosState', [])
			const subject = { getUserData: () => user }
			const key = documentBudgetKey(rpcBudgetKey(subject))
			await page.clock.install()
			const mounted = new Set()
			let hold = false
			let release
			await page.routeWebSocket(/\/ws(\?|$)/, socket => {
				const server = socket.connectToServer()
				server.onMessage(frame => {
					if (typeof frame === 'string') {
						let message
						try { message = JSON.parse(frame) } catch { socket.send(frame); return }
						if (message?.topic === 'demos:document-write' && message.event === 'mount') mounted.add(message.data.mount)
						if (hold && message?.topic === 'demos:document-write' && message.event === 'refused') {
							release = () => socket.send(frame)
							return
						}
					}
					socket.send(frame)
				})
			})
			await Promise.all([openKanban(page), openKanban(peer)])
			ids.push(await addCard(page, 'doing', 'accepted-' + Date.now()))
			ids.push(await addCard(page, 'todo', 'refused-' + Date.now()))
			const [accepted, refused] = ids
			await waitInColumn(peer, accepted, 'doing')
			await waitInColumn(peer, refused, 'todo')
			await deleteCard(page, accepted)
			await expect(card(peer, accepted)).toHaveCount(0)
			await expect(undoToast(page, accepted)).toHaveAccessibleName('Undo delete')

			// A full document budget interval outlasts the ordinary undo window.
			await limiter.reset(key)
			expect((await limiter.consume(subject, DOCUMENT_BYTE_BUDGET.points)).remaining).toBe(0)
			await confirmAndClick(page.getByTestId('kb-delete-' + refused), undefined, { undoable: true })
			const warning = page.getByTestId('document-refusal')
			await expect(warning).toContainText('Editing too quickly')
			await expect(page.getByTestId('kb-synced-badge')).toBeVisible()
			await waitInColumn(page, refused, 'todo')
			await waitInColumn(peer, refused, 'todo')
			// Check now. Polling until the stale toast expires would also pass.
			expect(await undoToast(page, refused).count()).toBe(0)
			await expect(undoToast(page, accepted)).toBeVisible()
			await expect(undoToast(page, accepted)).toBeDisabled()
			await expect(warning).toBeHidden({ timeout: 15_000 })
			await expect(undoToast(page, refused)).toHaveCount(0)
			await expect(undoToast(page, accepted)).toBeEnabled()

			// The earlier deletion means a fresh replica has a delete set
			// to upload. A refusal of that echo must not trigger more mounts.
			expect(mounted.size).toBe(2)

			// A restore already submitted can take longer than the window
			// to reach the server or receive a refusal.
			await limiter.ban(key, 4_000)
			hold = true
			await undoDeleteCard(page, accepted)
			await expect.poll(() => typeof release).toBe('function')
			await page.clock.fastForward(8_500)
			await expect(card(page, accepted)).toBeVisible()
			await expect(card(peer, accepted)).toHaveCount(0)
			hold = false
			release()
			await expect(warning).toContainText('Editing too quickly')
			await expect(page.getByTestId('kb-synced-badge')).toBeVisible()
			await expect(card(page, accepted)).toHaveCount(0)
			await expect(card(peer, accepted)).toHaveCount(0)
			await expect(warning).toBeHidden({ timeout: 15_000 })
			await expect(undoToast(page, accepted)).toBeEnabled()
			await undoDeleteCard(page, accepted)
			await waitInColumn(peer, accepted, 'doing')
			await expect(undoToast(page, accepted)).toHaveCount(0)
			await deleteCard(page, refused)
			await expect(card(peer, refused)).toHaveCount(0)
			await expect(undoToast(page, refused)).toBeVisible()
		} finally {
			for (const socket of sockets) socket.terminate()
			for (const id of ids) await deleteCard(peer, id)
			await Promise.allSettled([peer.close(), client.redis.quit()])
		}
	})

	test('a refused update keeps drafts and undo, and a delayed refusal cannot discard the next mount', async ({ page }) => {
		const mounts = []
		let deliver
		await page.routeWebSocket(/\/ws(\?|$)/, socket => {
			const server = socket.connectToServer()
			server.onMessage(frame => {
				let message
				try { message = JSON.parse(String(frame)) } catch { socket.send(frame); return }
				if (message?.topic === 'demos:document-write' && message.event === 'mount') {
					mounts.push(message.data.mount)
					const data = { ...message.data, message: 'Editing too quickly.', retryAfter: 500 }
					deliver = () => socket.send(JSON.stringify({ topic: message.topic, event: 'refused', data }))
				}
				socket.send(frame)
			})
		})
		await openKanban(page)
		await expect.poll(() => mounts.length).toBe(1)
		const first = deliver
		const active = await addCard(page, 'todo', 'active-' + Date.now())
		const deleted = await addCard(page, 'doing', 'deleted-' + Date.now())
		await deleteCard(page, deleted)
		const drafts = ['todo', 'doing', 'done']
		for (const col of drafts) await page.getByTestId('kb-add-input-' + col).fill('draft ' + col)
		await cardTitle(page, active).click()
		const input = page.getByTestId('kb-title-input-' + active)
		await input.fill('unfinished title')
		first()
		await expect(page.getByTestId('document-refusal')).toBeVisible()
		await expect.poll(() => mounts.length).toBe(2)
		expect(mounts[1]).not.toBe(mounts[0])
		await expect(page.getByTestId('kb-synced-badge')).toBeVisible()
		for (const col of drafts) await expect(page.getByTestId('kb-add-input-' + col)).toHaveValue('draft ' + col)
		await expect(input).toHaveValue('unfinished title')
		await expect(undoToast(page, deleted)).toBeVisible()
		await input.press('Escape')
		await undoDeleteCard(page, deleted)
		await expect(page.getByTestId('document-refusal')).toBeHidden()

		// Redeliver the first mount's notice, then use the live document
		// again so the assertion observes a complete synchronization.
		first()
		await renameCard(page, active, 'accepted rename')
		await expect(page.getByTestId('document-refusal')).toBeHidden()
		expect(mounts).toHaveLength(2)
		await deleteCard(page, active)
		await deleteCard(page, deleted)
	})

	test('renders all columns, forms, sync state, CRDT disclosure, and source link', async ({ page }) => {
		await openKanban(page)
		await expect(page.getByRole('heading', { name: 'Kanban: a shared CRDT document' })).toBeVisible()
		for (const column of ['todo', 'doing', 'done']) {
			await expect(page.getByTestId(`kb-col-${column}`)).toBeVisible()
			await expect(page.getByTestId(`kb-add-input-${column}`)).toHaveAttribute('placeholder', 'Add a card...')
			await expect(page.getByTestId(`kb-add-input-${column}`)).toBeEnabled()
			await expect(page.getByTestId(`kb-add-button-${column}`)).toBeDisabled()
			await assertColumnCount(page, column)
		}
		await expect(page.getByTestId('kb-syncing-badge')).toHaveCount(0)
		await expect(page.getByTestId('kb-degraded-badge')).toHaveCount(0)
		await expect(page.getByTestId('kb-readonly-badge')).toHaveCount(0)
		await expect(page.getByTestId('kb-error')).toHaveCount(0)
		await expect(page.getByText('local replica IS the offline queue', { exact: false }).first()).toBeVisible()
		await expect(page.getByRole('link', { name: 'src/live/demos/kanban.js' })).toHaveAttribute('href', /src\/live\/demos\/kanban\.js$/)
	})

	test('add-card inputs keep a useful target width across tablet and desktop-shell breakpoints', async ({ page }) => {
		await page.setViewportSize({ width: 640, height: 900 })
		await openKanban(page)

		for (const width of [640, 768, 1024]) {
			await page.setViewportSize({ width, height: 900 })
			for (const column of ['todo', 'doing', 'done']) {
				const geometry = await page.getByTestId(`kb-add-input-${column}`).evaluate((input) => {
					const form = input.closest('form')
					const button = form?.querySelector('button')
					const inputBox = input.getBoundingClientRect()
					const formBox = form?.getBoundingClientRect()
					const buttonBox = button?.getBoundingClientRect()
					return {
						inputWidth: inputBox.width,
						buttonWidth: buttonBox?.width ?? 0,
						insideForm: Boolean(formBox && inputBox.left >= formBox.left && (buttonBox?.right ?? Infinity) <= formBox.right + 0.5)
					}
				})
				expect(geometry.inputWidth, `${column} input at ${width}px`).toBeGreaterThanOrEqual(96)
				expect(geometry.inputWidth, `${column} input vs Add button at ${width}px`).toBeGreaterThan(geometry.buttonWidth)
				expect(geometry.insideForm, `${column} form containment at ${width}px`).toBe(true)
			}
		}
	})

	test('all three add forms, inline rename, both move directions, reload, and delete work', async ({ page }) => {
		await openKanban(page)
		const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`
		const ids = []
		try {
			ids.push(await addCard(page, 'todo', `e2e-todo-${stamp}`, true))
			ids.push(await addCard(page, 'doing', `e2e-doing-${stamp}`))
			ids.push(await addCard(page, 'done', `e2e-done-${stamp}`))
			const [todoId, doingId, doneId] = ids

			await expect(page.getByTestId(`kb-move-left-${todoId}`)).toBeDisabled()
			await expect(page.getByTestId(`kb-move-right-${doneId}`)).toBeDisabled()
			await expect(page.getByTestId(`kb-move-left-${doingId}`)).toHaveAccessibleName('Move to previous column')
			await expect(page.getByTestId(`kb-move-right-${doingId}`)).toHaveAccessibleName('Move to next column')
			await expect(page.getByTestId(`kb-delete-${doingId}`)).toHaveAccessibleName('Delete card')
			const renamed = `e2e-renamed-${stamp}`
			await renameCard(page, doingId, renamed)
			await expect(cardTitle(page, doingId)).toHaveText(renamed)
			await expect(cardTitle(page, doingId)).toHaveAccessibleName(`Edit title: ${renamed}`)

			await moveCard(page, todoId, 'right', 'doing')
			await moveCard(page, todoId, 'right', 'done')
			await moveCard(page, doneId, 'left', 'doing')
			await moveCard(page, doneId, 'left', 'todo')
			for (const column of ['todo', 'doing', 'done']) await assertColumnCount(page, column)

			await page.reload()
			await expect(page.getByTestId('kb-synced-badge')).toBeVisible({ timeout: 15_000 })
			await waitInColumn(page, todoId, 'done')
			await waitInColumn(page, doneId, 'todo')
			await expect(cardTitle(page, doingId)).toHaveText(renamed)
		} finally {
			for (const id of ids) await deleteCard(page, id)
		}
	})

	test('a failed reconnect attempt keeps a deletion opened while offline', async ({ page }) => {
		const seen = await refuseRpc(page, 'visitor/myIdentity', { times: 0 })
		await openKanban(page)
		const title = 'offline confirmation ' + crypto.randomUUID()
		const id = await addCard(page, 'todo', title)
		let attempts = 0
		let offline = true
		await page.routeWebSocket(/\/ws(\?|$)/, async socket => {
			if (!offline) return void socket.connectToServer()
			attempts++
			await socket.close({ code: 1012 })
		})
		try {
			await seen.disconnect()
			await expect.poll(() => attempts).toBeGreaterThan(0)
			await page.getByTestId('kb-delete-' + id).click()
			const cancel = page.getByTestId('reset-cancel')
			await expect(cancel).toBeVisible()
			const before = attempts
			await expect.poll(() => attempts, { timeout: 15000 }).toBeGreaterThan(before)
			await expect(cancel).toBeVisible()
			await cancel.click()
			await expect(cardTitle(page, id)).toHaveText(title)
		} finally {
			offline = false
			// Start a fresh connection for cleanup. Waiting for the third
			// exponential backoff can exhaust the test after it has passed.
			await openKanban(page)
			await deleteCard(page, id)
		}
	})

	test('cancelling the delete confirmation keeps the card and offers no undo', async ({ page }) => {
		await openKanban(page)
		const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`
		let id = ''
		try {
			id = await addCard(page, 'todo', `e2e-cancel-${stamp}`)
			await cancelDeleteCard(page, id)
			// Nothing was destroyed, so there must be nothing to take back.
			await expect(page.getByTestId('kb-undo-toast')).toHaveCount(0)
			await expect(cardTitle(page, id)).toHaveText(`e2e-cancel-${stamp}`)
		} finally {
			if (id) await deleteCard(page, id)
		}
	})

	test('undo restores a deleted card to its original column and position, body intact', async ({ page }) => {
		await openKanban(page)
		const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`
		const ids = []
		try {
			// Three in one column so the restore has a real position to get
			// wrong: re-inserting at the end would still satisfy a count check.
			ids.push(await addCard(page, 'doing', `e2e-undo-a-${stamp}`))
			ids.push(await addCard(page, 'doing', `e2e-undo-b-${stamp}`))
			ids.push(await addCard(page, 'doing', `e2e-undo-c-${stamp}`))
			const before = await columnCardIds(page, 'doing')
			const middle = ids[1]

			await deleteCard(page, middle)
			await expect(undoToast(page, middle)).toBeVisible()
			await undoDeleteCard(page, middle)

			await waitInColumn(page, middle, 'doing')
			expect(await columnCardIds(page, 'doing')).toEqual(before)
			await expect(cardTitle(page, middle)).toHaveText(`e2e-undo-b-${stamp}`)
			// The window is spent once used; a second undo must not double-insert.
			await expect(undoToast(page, middle)).toHaveCount(0)
			await assertColumnCount(page, 'doing')
		} finally {
			for (const id of ids) await deleteCard(page, id)
		}
	})

	test('an unused undo window expires and the delete becomes permanent', async ({ page }) => {
		await openKanban(page)
		const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`
		const id = await addCard(page, 'todo', `e2e-expiry-${stamp}`)

		await deleteCard(page, id)
		await expect(undoToast(page, id)).toBeVisible()
		// Poll it away rather than sleeping the window: this fails both if the
		// toast never expires and if it never appeared in the first place.
		await expect(undoToast(page, id)).toHaveCount(0, { timeout: 20_000 })
		await expect(card(page, id)).toHaveCount(0)

		await page.reload()
		await expect(page.getByTestId('kb-synced-badge')).toBeVisible({ timeout: 15_000 })
		await expect(card(page, id)).toHaveCount(0)
	})

	test('two identities concurrently move and rename different cards without index-shift loss', async ({ browser }) => {
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const ids = []
		try {
			await Promise.all([openKanban(a), openKanban(b)])
			const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`
			const [idA, idB] = await Promise.all([
				addCard(a, 'todo', `e2e-concurrent-a-${stamp}`),
				addCard(b, 'todo', `e2e-concurrent-b-${stamp}`)
			])
			ids.push(idA, idB)
			await Promise.all([waitInColumn(a, idB, 'todo'), waitInColumn(b, idA, 'todo')])

			await Promise.all([
				moveCard(a, idA, 'right', 'doing'),
				moveCard(b, idB, 'right', 'doing')
			])
			await Promise.all([
				waitInColumn(a, idB, 'doing'),
				waitInColumn(b, idA, 'doing')
			])
			await expect(card(b, idA)).not.toHaveClass(/ring-2/)
			await expect(card(a, idB)).not.toHaveClass(/ring-2/)
			await Promise.all([
				renameCard(a, idA, `e2e-a-renamed-${stamp}`),
				renameCard(b, idB, `e2e-b-renamed-${stamp}`)
			])
			await expect(cardTitle(a, idB)).toHaveText(`e2e-b-renamed-${stamp}`, { timeout: 10_000 })
			await expect(cardTitle(b, idA)).toHaveText(`e2e-a-renamed-${stamp}`, { timeout: 10_000 })
			await Promise.all([
				expect(card(b, idA)).toHaveClass(/ring-2/),
				expect(card(a, idB)).toHaveClass(/ring-2/),
				expect(card(a, idA)).not.toHaveClass(/ring-2/),
				expect(card(b, idB)).not.toHaveClass(/ring-2/)
			])

		} finally {
			for (const id of ids) await deleteCard(b, id)
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})

	test('offline local edits and online peer edits reconcile after reconnect', async ({ browser, browserName }) => {
		test.skip(browserName === 'webkit', 'Playwright WebKit context.setOffline(true) does not sever an already-open WebSocket')
		test.setTimeout(45_000)
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const ids = []
		try {
			await Promise.all([openKanban(a), openKanban(b)])
			const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`
			const ownId = await addCard(a, 'todo', `e2e-offline-own-${stamp}`)
			const peerId = await addCard(b, 'todo', `e2e-offline-peer-${stamp}`)
			ids.push(ownId, peerId)
			await Promise.all([waitForCard(a, `e2e-offline-peer-${stamp}`), waitForCard(b, `e2e-offline-own-${stamp}`)])

			await ctxA.setOffline(true)
			await renameCard(a, ownId, `e2e-offline-own-edited-${stamp}`)
			await moveCard(a, ownId, 'right', 'doing')
			await renameCard(b, peerId, `e2e-offline-peer-edited-${stamp}`)
			await moveCard(b, peerId, 'right', 'doing')
			await expect(cardTitle(a, peerId)).toHaveText(`e2e-offline-peer-${stamp}`)
			await expect(cardTitle(b, ownId)).toHaveText(`e2e-offline-own-${stamp}`)

			await ctxA.setOffline(false)
			await expect(a.getByTestId('kb-synced-badge')).toBeVisible({ timeout: 20_000 })
			await expect(cardTitle(a, peerId)).toHaveText(`e2e-offline-peer-edited-${stamp}`, { timeout: 20_000 })
			await expect(cardTitle(b, ownId)).toHaveText(`e2e-offline-own-edited-${stamp}`, { timeout: 20_000 })
			await Promise.all([
				waitInColumn(a, peerId, 'doing'),
				waitInColumn(b, ownId, 'doing')
			])
		} finally {
			await ctxA.setOffline(false).catch(() => {})
			for (const id of ids) await deleteCard(b, id)
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})

	test('a peer card uses the fallback for invalid colors on mount and update', async ({ browser }) => {
		const ctxWriter = await browser.newContext()
		const ctxReader = await browser.newContext()
		const writer = await ctxWriter.newPage()
		const reader = await ctxReader.newPage()
		const id = crypto.randomUUID()
		const fixture = { id, title: `Card color ${id}`, column: 'todo' }
		let writerReady = false
		try {
			const exposed = await exposeKanbanDoc(writer)
			await Promise.all([openKanban(writer), openKanban(reader)])
			expect(exposed(), 'the writer page was served the kanban stub').toBe(true)
			writerReady = true
			await writeCardThroughReplica(writer, { ...fixture, color: '#000000; --card-marker: 1' })
			await waitInColumn(reader, id, 'todo')
			const dot = reader.getByTestId(`kb-color-${id}`)
			await expect(dot).toHaveCSS('background-color', 'rgb(136, 136, 136)')
			expect(await dot.evaluate(el => el.style.getPropertyValue('--card-marker'))).toBe('')

			await writeCardThroughReplica(writer, { ...fixture, color: '#123456' })
			await expect(dot).toHaveCSS('background-color', 'rgb(18, 52, 86)')
			await writeCardThroughReplica(writer, { ...fixture, color: 'url(#card-color)' })
			await expect(dot).toHaveCSS('background-color', 'rgb(136, 136, 136)')
			await expect(dot).toHaveCSS('background-image', 'none')
		} finally {
			try {
				if (writerReady) await removeCardFixture(writer, id)
			} finally {
				await Promise.allSettled([ctxWriter.close(), ctxReader.close()])
			}
		}
	})

	test('primary controls meet the 44px floor on a coarse-pointer rung', async ({ browser }) => {
		const { context, page } = await openTouchPage(browser)
		let id = ''
		try {
			await openKanban(page)
			id = await addCard(page, 'todo', `e2e-touch-${Date.now()}-${Math.random().toString(16).slice(2)}`)
			await expectTouchTarget(page.getByTestId(`kb-move-right-${id}`))
			await expectTouchTarget(page.getByTestId(`kb-delete-${id}`))
		} finally {
			if (id) await deleteCard(page, id)
			await context.close()
		}
	})
})
