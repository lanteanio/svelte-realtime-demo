import { expect, test } from '@playwright/test'
import { setTimeout as delay } from 'node:timers/promises'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { confirmAndClick, waitForWS } from './helpers.js'
import { addCard, cardTitle, deleteCard, openKanban, renameCard } from './kanban-helpers.js'
import { traffic } from './traffic.js'

function documentUpdate(text) {
	try { return JSON.parse(text)?.rpc?.endsWith?.('/__doc/update') === true }
	catch { return false }
}

// Each pair of turns includes one local edit and one remote edit. Include
// selection presence, sync and heartbeat traffic in the same allowance.
function checkTraffic(sample, pairs) {
	for (const [name, { opened, sent, received }] of Object.entries(sample)) {
		const editor = name === 'editor'
		expect(opened, name + ' socket replacements').toBe(0)
		expect(sent.textUpdates + sent.binary, name + ' document sends').toBeGreaterThanOrEqual(pairs)
		expect(received.binary, name + ' binary peer changes').toBeGreaterThanOrEqual(pairs)
		expect(sent.frames / pairs, name + ' outbound frames').toBeLessThanOrEqual(editor ? 6 : 3)
		expect(received.frames / pairs, name + ' inbound frames').toBeLessThanOrEqual(editor ? 10 : 3)
		expect(sent.bytes / pairs, name + ' outbound bytes').toBeLessThanOrEqual(1024)
		expect(received.bytes / pairs, name + ' inbound bytes').toBeLessThanOrEqual(editor ? 2048 : 1024)
	}
}

async function openPeer(browser, baseURL) {
	const context = await browser.newContext({ baseURL })
	const editor = await context.newPage()
	const board = await context.newPage()
	const meters = { editor: traffic(editor, documentUpdate), kanban: traffic(board, documentUpdate) }
	try {
		await Promise.all([editor.goto('/demos/collab-editor'), openKanban(board)])
		await waitForWS(editor)
		await expect(editor.getByTestId('collab-doc-synced')).toHaveText('synced', { timeout: 15_000 })
		return { context, editor, board, meters }
	} catch (error) {
		await context.close()
		throw error
	}
}

async function expectText(peer, id, text) {
	await Promise.all([
		expect(peer.editor.getByTestId('collab-offset-textarea')).toHaveValue(text),
		expect(peer.editor.getByTestId('collab-crdt-textarea')).toHaveValue(text),
		expect(cardTitle(peer.board, id)).toHaveText(text)
	])
}

test('editor and Kanban edits keep crossing replicas for two minutes on the original sockets', async ({ browser, baseURL }) => {
	test.setTimeout(240_000)
	test.skip(!process.env.INSTANCE_B || process.env.LOCAL_E2E !== '1', 'requires two isolated replicas and disposable shared documents')
	const origins = [baseURL, process.env.INSTANCE_B].map(url => assertSafeE2ETarget(url))
	for (const url of origins) expect(['localhost', '127.0.0.1', '[::1]']).toContain(url.hostname)
	expect(origins[0].origin).not.toBe(origins[1].origin)
	const peers = []
	let id
	try {
		for (const url of origins) peers.push(await openPeer(browser, url.origin))
		const [a, b] = peers
		const label = 'Shared ' + crypto.randomUUID()
		id = await addCard(a.board, 'todo', label)
		await a.editor.getByTestId('collab-offset-textarea').fill(label)
		await Promise.all(peers.map(peer => expectText(peer, id, label)))
		for (const { meters } of peers) {
			for (const sample of Object.values(meters)) expect(sample().opened).toBe(1)
		}

		// Schedule from the last start so a slow handover cannot shorten the soak.
		const start = performance.now()
		const turns = 32
		for (let i = 0; i < turns; i++) {
			const tick = performance.now()
			const writer = i % 2 === 0 ? b : a
			const panel = i % 4 < 2 ? 'offset' : 'crdt'
			const text = label + ' turn ' + (i + 1)
			await Promise.all([
				writer.editor.getByTestId('collab-' + panel + '-textarea').fill(text),
				renameCard(writer.board, id, text)
			])
			await Promise.all(peers.map(peer => expectText(peer, id, text)))
			if (i + 1 < turns) await delay(Math.max(0, 4000 - (performance.now() - tick)))
		}
		const samples = peers.map(({ meters }) => ({ editor: meters.editor(), kanban: meters.kanban() }))
		const report = JSON.stringify({ turns, elapsedMs: performance.now() - start, samples })
		console.log('DOCUMENT_TRAFFIC ' + report)
		await test.info().attach('document-traffic.json', { body: report, contentType: 'application/json' })
		for (const peer of samples) checkTraffic(peer, turns / 2)
	} finally {
		try {
			if (id) await Promise.all([
				deleteCard(peers[0].board, id),
				confirmAndClick(peers[0].editor.getByTestId('collab-clear'))
			])
		} finally {
			await Promise.all(peers.map(peer => peer.context.close()))
		}
	}
})
