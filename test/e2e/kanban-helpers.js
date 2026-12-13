import { expect } from '@playwright/test'
import { confirmAndClick, dismissConfirmation } from './helpers.js'

export async function openKanban(page, url = '/demos/kanban') {
	await page.goto(url)
	await expect(page.getByTestId('kb-synced-badge')).toBeVisible({ timeout: 15_000 })
}

export function card(page, id) {
	return page.getByTestId(`kb-card-${id}`)
}

export function cardTitle(page, id) {
	return page.getByTestId(`kb-title-${id}`)
}

export async function findCardId(page, title) {
	return page.locator('[data-testid^="kb-card-"]').evaluateAll((nodes, expected) => {
		const found = nodes.find((node) => node.querySelector('[data-testid^="kb-title-"]')?.textContent === expected)
		return found?.getAttribute('data-testid')?.slice('kb-card-'.length) ?? ''
	}, title)
}

export async function waitForCard(page, title) {
	await expect.poll(() => findCardId(page, title), { timeout: 10_000 }).not.toBe('')
	return findCardId(page, title)
}

export async function addCard(page, column, title, submitWithEnter = false) {
	const input = page.getByTestId(`kb-add-input-${column}`)
	const button = page.getByTestId(`kb-add-button-${column}`)
	await input.fill(title)
	await expect(button).toBeEnabled()
	if (submitWithEnter) await input.press('Enter')
	else await button.click()
	const id = await waitForCard(page, title)
	await expect(input).toHaveValue('')
	await expect(button).toBeDisabled()
	await waitInColumn(page, id, column)
	return id
}

const KANBAN_STUB_RE = /([\w$]+)\s*=\s*\{\s*_sync\s*:\s*[\w$.]+\(\s*["'`]demos\/kanban\/kanban\/__doc\/sync["'`]/

/**
 * Make the page's generated `kanban` stub reachable from the console, the
 * way a modified client would: the client chunk that defines it is served
 * with one assignment appended. Property names and RPC paths survive
 * minification; the stub's local name is read from the chunk. Call before
 * the page loads. Resolves to a function reporting whether a chunk matched.
 */
export async function exposeKanbanDoc(page) {
	let exposed = false
	await page.route('**/_app/immutable/**/*.js', async (route) => {
		const response = await route.fetch()
		const body = await response.text()
		const match = KANBAN_STUB_RE.exec(body)
		if (!match) return route.fulfill({ response, body })
		exposed = true
		await route.fulfill({ response, body: `${body}\n;globalThis.__kanbanDoc = ${match[1]};\n` })
	})
	return () => exposed
}

/**
 * Write a card record straight into the shared document from the console,
 * bypassing the page's forms. The stub's `doc()` returns the page's own
 * reference-counted replica, so the write goes out on the live channel like
 * any edit. Needs `exposeKanbanDoc` installed before the page loaded.
 */
export function writeCardThroughReplica(page, { id, title, color, column }) {
	return page.evaluate((card) => {
		const board = globalThis.__kanbanDoc.doc(document.querySelector('[data-testid="kb-synced-badge"]').dataset.generation)
		try {
			board.transact(() => {
				board.map('cards').set(card.id, { title: card.title, color: card.color })
				const order = board.array(`order-${card.column}`)
				if (!order.toArray().includes(card.id)) order.push(card.id)
			})
		} finally {
			board.destroy()
		}
	}, { id, title, color, column })
}

// The writer owns this fixture. Cleanup works even if the reader never
// received or rendered the card.
export function removeCardFixture(page, id) {
	return page.evaluate((id) => {
		const board = globalThis.__kanbanDoc.doc(document.querySelector('[data-testid="kb-synced-badge"]').dataset.generation)
		try {
			board.transact(() => {
				board.map('cards').delete(id)
				const order = board.array('order-todo')
				const ids = order.toArray()
				for (let i = ids.length - 1; i >= 0; i--) {
					if (ids[i] === id) order.delete(i)
				}
			})
		} finally {
			board.destroy()
		}
	}, id)
}

export async function waitInColumn(page, id, column) {
	await expect(page.getByTestId(`kb-cards-${column}`).getByTestId(`kb-card-${id}`)).toBeVisible({ timeout: 10_000 })
	for (const other of ['todo', 'doing', 'done'].filter((candidate) => candidate !== column)) {
		await expect(page.getByTestId(`kb-cards-${other}`).getByTestId(`kb-card-${id}`)).toHaveCount(0)
	}
}

export async function renameCard(page, id, title) {
	await cardTitle(page, id).click()
	const input = page.getByTestId(`kb-title-input-${id}`)
	await expect(input).toBeFocused()
	await input.fill(title)
	// Renames commit on blur/Enter so remote edits cannot clobber the caret.
	await input.press('Enter')
	await expect(cardTitle(page, id)).toHaveText(title)
	await expect(cardTitle(page, id)).toBeFocused()
}

export async function moveCard(page, id, direction, destination) {
	await page.getByTestId(`kb-move-${direction}-${id}`).click()
	await waitInColumn(page, id, destination)
}

export async function deleteCard(page, id) {
	if (await card(page, id).count() === 0) return
	await confirmAndClick(page.getByTestId(`kb-delete-${id}`), undefined, { undoable: true })
	await expect(card(page, id)).toHaveCount(0, { timeout: 10_000 })
}

/** Cancel a delete at the confirmation gate; the card must survive. */
export async function cancelDeleteCard(page, id) {
	await dismissConfirmation(page.getByTestId(`kb-delete-${id}`), undefined, { undoable: true })
	await expect(card(page, id)).toHaveCount(1)
}

export function undoToast(page, id) {
	return page.getByTestId(`kb-undo-${id}`)
}

/** Take back a delete inside its window and wait for the card to come back. */
export async function undoDeleteCard(page, id) {
	await undoToast(page, id).click()
	await expect(card(page, id)).toHaveCount(1, { timeout: 10_000 })
}

/** The column's card ids in render order - the oracle for a positional restore. */
export function columnCardIds(page, column) {
	return page.getByTestId(`kb-cards-${column}`).locator('[data-testid^="kb-card-"]').evaluateAll(
		(nodes) => nodes.map((node) => node.getAttribute('data-testid')?.slice('kb-card-'.length) ?? '')
	)
}

export async function assertColumnCount(page, column) {
	const cards = await page.getByTestId(`kb-cards-${column}`).locator('[data-testid^="kb-card-"]').count()
	await expect(page.getByTestId(`kb-count-${column}`)).toHaveText(String(cards))
}
