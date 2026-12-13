import { test, expect } from '@playwright/test'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import {
	addCard,
	cardTitle,
	deleteCard,
	exposeKanbanDoc,
	removeCardFixture,
	writeCardThroughReplica,
	moveCard,
	openKanban,
	renameCard,
	waitInColumn
} from './kanban-helpers.js'

const INSTANCE_A = assertSafeE2ETarget(process.env.BASE_URL || 'http://localhost:3091').href.replace(/\/$/, '')
const INSTANCE_B = assertSafeE2ETarget(process.env.INSTANCE_B || 'http://localhost:3092').href.replace(/\/$/, '')

test.skip(!process.env.INSTANCE_B, 'kanban cluster coverage requires two explicit replica targets')

test.describe('cluster: /demos/kanban', () => {
	test('a peer can edit neighbouring cards while an incomplete record catches up', async ({ browser }) => {
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const id = crypto.randomUUID()
		let neighbour = ''
		let writerReady = false
		try {
			const exposed = await exposeKanbanDoc(a)
			await Promise.all([openKanban(a), openKanban(b)])
			expect(exposed()).toBe(true)
			writerReady = true
			const fixture = { id, color: '#123456', column: 'todo' }
			await writeCardThroughReplica(a, { ...fixture, title: null })
			neighbour = await addCard(a, 'todo', `Neighbour ${id}`)
			await waitInColumn(b, neighbour, 'todo')
			await expect(b.getByTestId(`kb-card-${id}`)).toHaveCount(0)
			await renameCard(b, neighbour, `Renamed ${id}`)
			await expect(cardTitle(a, neighbour)).toHaveText(`Renamed ${id}`)

			await writeCardThroughReplica(a, { ...fixture, title: `Ready ${id}` })
			await waitInColumn(b, id, 'todo')
			await expect(cardTitle(b, id)).toHaveText(`Ready ${id}`)
		} finally {
			try {
				if (writerReady) await removeCardFixture(a, id)
				if (neighbour) await deleteCard(a, neighbour)
			} finally {
				await Promise.allSettled([ctxA.close(), ctxB.close()])
			}
		}
	})

	test('two visitors moving the same card offline converge on one card', async ({ browser }) => {
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		let id = ''
		try {
			const inspect = await exposeKanbanDoc(b)
			await Promise.all([openKanban(a), openKanban(b)])
			expect(inspect()).toBe(true)
			id = await addCard(a, 'todo', `Move together ${crypto.randomUUID()}`)
			await waitInColumn(b, id, 'todo')
			await ctxA.setOffline(true)
			await expect(a.getByTestId('kb-syncing-badge')).toBeVisible()
			await Promise.all([moveCard(a, id, 'right', 'doing'), moveCard(b, id, 'right', 'doing')])
			await ctxA.setOffline(false)
			await expect(a.getByTestId('kb-synced-badge')).toBeVisible({ timeout: 15_000 })

			// The CRDT preserves both insertions even though the view lists one card.
			await expect.poll(() => b.evaluate((id) => {
				const replica = globalThis.__kanbanDoc.doc(document.querySelector('[data-testid="kb-synced-badge"]').dataset.generation)
				try {
					return replica.array('order-doing').toArray().filter(entry => entry === id).length
				} finally {
					replica.destroy()
				}
			}, id), { timeout: 15_000 }).toBe(2)

			const title = `Merged ${id}`
			await renameCard(a, id, title)
			await expect(cardTitle(b, id)).toHaveText(title)
			for (const page of [a, b]) await waitInColumn(page, id, 'doing')
			await moveCard(b, id, 'right', 'done')
			await waitInColumn(a, id, 'done')
		} finally {
			try {
				await ctxA.setOffline(false)
				if (id) await deleteCard(b, id)
			} finally {
				await Promise.allSettled([ctxA.close(), ctxB.close()])
			}
		}
	})

	test('different cards edited concurrently on explicit replicas converge without transient duplication', async ({ browser }) => {
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const ids = []
		try {
			await Promise.all([
				openKanban(a, `${INSTANCE_A}/demos/kanban`),
				openKanban(b, `${INSTANCE_B}/demos/kanban`)
			])
			const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`
			const [idA, idB] = await Promise.all([
				addCard(a, 'todo', `e2e-cluster-a-${stamp}`),
				addCard(b, 'todo', `e2e-cluster-b-${stamp}`)
			])
			ids.push(idA, idB)
			await Promise.all([waitInColumn(a, idB, 'todo'), waitInColumn(b, idA, 'todo')])

			await Promise.all([
				moveCard(a, idA, 'right', 'doing'),
				moveCard(b, idB, 'right', 'doing')
			])
			await Promise.all([
				renameCard(a, idA, `e2e-cluster-a-renamed-${stamp}`),
				renameCard(b, idB, `e2e-cluster-b-renamed-${stamp}`)
			])
			for (const page of [a, b]) {
				await waitInColumn(page, idA, 'doing')
				await waitInColumn(page, idB, 'doing')
				await expect(cardTitle(page, idA)).toHaveText(`e2e-cluster-a-renamed-${stamp}`, { timeout: 10_000 })
				await expect(cardTitle(page, idB)).toHaveText(`e2e-cluster-b-renamed-${stamp}`, { timeout: 10_000 })
			}
		} finally {
			for (const id of ids) await deleteCard(b, id)
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})
})
