import { test, expect } from '@playwright/test'
import { setTimeout as delay } from 'node:timers/promises'
import * as Y from 'yjs'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { DOCUMENT_RESET_BYTES } from '../../src/lib/server/document-limits.js'
import { addCard, card, deleteCard, openKanban, undoToast, waitInColumn } from './kanban-helpers.js'
import { confirmAndClick } from './helpers.js'
import { connect, envelopes, visitor } from './visitor-sockets.js'
import { callRpc } from './ws-rpc.js'

test.skip(!process.env.INSTANCE_B || process.env.LOCAL_E2E !== '1' || !process.env.REDIS_URL,
	'requires disposable Redis and at least two local replicas')

function targets(baseURL) {
	const urls = [baseURL, process.env.INSTANCE_B].map(url => assertSafeE2ETarget(url))
	for (const url of [...urls, new URL(process.env.REDIS_URL)]) {
		expect(['localhost', '127.0.0.1', '[::1]']).toContain(url.hostname)
	}
	expect(urls[0].origin).not.toBe(urls[1].origin)
	return urls.map(url => url.origin)
}

async function editor(browser, origin) {
	const page = await browser.newPage()
	await page.goto(origin + '/demos/collab-editor')
	await expect(page.getByTestId('collab-doc-synced')).toHaveText('synced', { timeout: 15_000 })
	return page
}

test('one network filling the editor across scopes cannot lock out other visitors', async ({ playwright, browser, baseURL }) => {
	test.setTimeout(110_000)
	const [a, b] = targets(baseURL)
	const client = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false })
	const key = 'demos:collab-editor:doc:'
	const route = 'demos/collab-editor/editorDoc/__doc/'
	const pages = []
	const sockets = []
	try {
		const writer = await editor(browser, a)
		pages.push(writer)
		const reader = await editor(browser, b)
		pages.push(reader)
		const input = page => page.getByTestId('collab-offset-textarea')
		await input(writer).fill('Before the automatic reset')
		await expect(input(reader)).toHaveValue('Before the automatic reset')
		const selection = reader.locator('[data-testid="collab-offset-selection-row"][data-local="false"]')
		await input(writer).evaluate(element => {
			element.focus()
			element.setSelectionRange(0, 6)
			element.dispatchEvent(new Event('select', { bubbles: true }))
		})
		await expect(selection.filter({ hasText: 'Before' })).toHaveCount(1)
		await writer.evaluate(() => { window.originalDocument = true })
		const old = await client.redis.get(key + 'generation')
		const writers = []
		for (const [origin, tenant] of [[a, 'acme'], [b, 'globex'], [a, null]]) {
			const cookie = await visitor(playwright, origin, { tenant })
			const socket = await connect(origin, cookie, sockets, { localAddress: '127.0.0.49' })
			await callRpc(socket.ws, route + 'sync', [old, null, 1])
			writers.push(socket)
		}

		// Two visitors spend almost 64 KiB each. A new cookie alone
		// cannot buy a third allowance on that network.
		let writes = 0
		function send(socket) {
			const doc = new Y.Doc()
			doc.getMap('unused').set(String(++writes), 'x'.repeat(8000))
			return callRpc(socket.ws, route + 'update', [old, Array.from(Y.encodeStateAsUpdate(doc)), 1])
		}
		for (let window = 0; window < 5; window++) {
			for (let n = 0; n < 16; n++) {
				await send(writers[n % 2])
				if (await client.redis.get(key + 'generation') !== old) break
			}
			if (await client.redis.get(key + 'generation') !== old) break
			await expect(send(writers[2])).rejects.toMatchObject({ code: 'RATE_LIMITED' })
			const refusal = envelopes(writers[2].frames).filter(event => event.event === 'refused').at(-1)
			expect(refusal?.data.retryAfter).toBeGreaterThan(0)
			if (!window) {
				await expect.poll(() => client.redis.strlen(key + 'snapshot')).toBeGreaterThan(120_000)
			}
			await delay(refusal.data.retryAfter + 200)
		}
		expect(writes).toBeGreaterThan(50)
		expect(await client.redis.get(key + 'generation')).not.toBe(old)
		for (const page of pages) {
			await expect(page.getByTestId('document-reset')).toBeVisible()
			await expect(page.getByTestId('collab-doc-synced')).toHaveText('synced')
			await expect(input(page)).toHaveValue('')
		}
		expect(await writer.evaluate(() => window.originalDocument)).toBe(true)
		await input(reader).fill('After the reset')
		await expect(input(writer)).toHaveValue('After the reset')
		await expect(selection).toHaveCount(0)
		const late = await editor(browser, a)
		pages.push(late)
		await expect(input(late)).toHaveValue('After the reset')
		await expect.poll(() => client.redis.strlen(key + 'snapshot')).toBeGreaterThan(0)
		const bytes = await client.redis.getBuffer(key + 'snapshot')
		expect(bytes.length).toBeLessThan(DOCUMENT_RESET_BYTES)
		const saved = new Y.Doc()
		Y.applyUpdate(saved, bytes)
		expect(saved.getMap('unused').size).toBe(0)
		expect(saved.getText('body').toString()).toBe('After the reset')
		await confirmAndClick(writer.getByTestId('collab-clear'))
		await expect(input(reader)).toHaveValue('')
	} finally {
		for (const ws of sockets) ws.terminate()
		await Promise.allSettled([...pages.map(page => page.close()), client.redis.quit()])
	}
})

test('the daily reset discards offline edits and expired undo snapshots without a reload', async ({ browser, baseURL }) => {
	test.setTimeout(60_000)
	const [a, b] = targets(baseURL)
	const client = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false })
	const key = 'demos:kanban:doc:'
	const online = await browser.newPage()
	const offline = await browser.newPage()
	try {
		await Promise.all([openKanban(online, a + '/demos/kanban'), openKanban(offline, b + '/demos/kanban')])
		const first = await addCard(online, 'todo', 'Before the reset')
		await waitInColumn(offline, first, 'todo')
		await offline.context().setOffline(true)
		await expect(offline.getByTestId('kb-syncing-badge')).toBeVisible()
		const stale = await addCard(offline, 'doing', 'Offline before reset')
		const undo = await addCard(online, 'todo', 'Remove before reset')
		await deleteCard(online, undo)
		await expect(undoToast(online, undo)).toBeVisible()
		await online.evaluate(() => { window.originalDocument = true })
		const old = await client.redis.get(key + 'generation')
		await client.redis.multi().pexpire(key + 'generation', 1).pexpire(key + 'snapshot', 1).exec()
		await expect(online.getByTestId('document-reset')).toBeVisible()
		const synced = online.getByTestId('kb-synced-badge')
		await expect(synced).toBeVisible()
		expect(await synced.getAttribute('data-generation')).not.toBe(old)
		expect(await online.evaluate(() => window.originalDocument)).toBe(true)
		await expect(undoToast(online, undo)).toHaveCount(0)
		await expect(card(online, first)).toHaveCount(0)
		const fresh = await addCard(online, 'doing', 'After the reset')
		await offline.context().setOffline(false)
		await expect(offline.getByTestId('document-reset')).toBeVisible({ timeout: 20_000 })
		await waitInColumn(offline, fresh, 'doing')
		const other = await addCard(offline, 'done', 'Reconnected')
		await waitInColumn(online, other, 'done')
		for (const page of [online, offline]) {
			await expect(card(page, stale)).toHaveCount(0)
			await expect(card(page, first)).toHaveCount(0)
		}
		await deleteCard(online, fresh)
		await deleteCard(online, other)
	} finally {
		await Promise.allSettled([online.close(), offline.close(), client.redis.quit()])
	}
})
