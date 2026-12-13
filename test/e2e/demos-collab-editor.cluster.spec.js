import { test, expect } from '@playwright/test'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { confirmAndClick, waitForWS } from './helpers.js'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createRateLimit } from 'svelte-adapter-uws-extensions/redis/ratelimit'
import { DOCUMENT_BYTE_BUDGET, documentBudgetKey } from '../../src/lib/server/document-limits.js'
import { rpcBudgetKey } from '../../src/lib/server/rpc-budget-key.js'
import { connect, visitor } from './visitor-sockets.js'
import { callRpc } from './ws-rpc.js'
import { frameEvents } from './wire-frames.js'

// Cross-replica proof for /demos/collab-editor. The two browser contexts are
// pinned to different app instances sharing Redis. This exercises the two
// claims that a single-tab test cannot establish: live.doc edits converge
// across replicas, and multiplayer selection state follows those edits with
// deliberately different offset and CRDT semantics.

const INSTANCE_A = assertSafeE2ETarget(process.env.BASE_URL || 'http://localhost:3091').href.replace(/\/$/, '')
const INSTANCE_B = assertSafeE2ETarget(process.env.INSTANCE_B || 'http://localhost:3092').href.replace(/\/$/, '')
const INSTANCE_C = process.env.INSTANCE_C
	? assertSafeE2ETarget(process.env.INSTANCE_C).href.replace(/\/$/, '')
	: INSTANCE_B

async function openAt(page, origin) {
	await page.goto(`${origin}/demos/collab-editor`)
	await waitForWS(page)
	await expect(page.getByTestId('collab-doc-synced')).toHaveText('synced', { timeout: 15_000 })
}

async function expectDocument(page, value) {
	await expect(page.getByTestId('collab-offset-textarea')).toHaveValue(value, { timeout: 10_000 })
	await expect(page.getByTestId('collab-crdt-textarea')).toHaveValue(value, { timeout: 10_000 })
	await expect(page.getByTestId('collab-doc-length')).toHaveText(`${value.length} chars`, { timeout: 10_000 })
}

async function selectRange(locator, start, end) {
	await locator.evaluate((element, range) => {
		element.focus()
		element.setSelectionRange(range.start, range.end)
		element.dispatchEvent(new Event('select', { bubbles: true }))
	}, { start, end })
}

function parseWsEnvelopes(payload) {
	if (typeof payload !== 'string') return []
	let frame
	try { frame = JSON.parse(payload) } catch { return [] }
	if (!frame || typeof frame !== 'object') return []
	if (frame.type === 'batch') return frameEvents(frame)
	if (Array.isArray(frame.events)) return frame.events
	if (Array.isArray(frame.batch)) return frame.batch
	return [frame]
}

function trackSelectionUpdates(page) {
	const received = []
	page.on('websocket', (ws) => {
		ws.on('framereceived', ({ payload }) => {
			for (const ev of parseWsEnvelopes(payload)) {
				if (
					(ev?.topic === 'demos:collab-editor:offset:presence' || ev?.topic === 'demos:collab-editor:crdt:presence')
					&& ev?.event === 'update'
					&& ev?.data
					&& Object.prototype.hasOwnProperty.call(ev.data, 'selection')
				) {
					received.push({ topic: ev.topic, data: ev.data })
				}
			}
		})
	})
	return received
}

test.describe('cluster: /demos/collab-editor cross-replica', () => {
	test.describe.configure({ mode: 'serial' })
	test.skip(!process.env.INSTANCE_B, 'requires INSTANCE_B (two instances on shared Redis/Postgres)')

	test('refused edits leave the stored snapshot and cross-replica update channel untouched', async ({ playwright, browser }) => {
		test.skip(process.env.LOCAL_E2E !== '1' || !process.env.REDIS_URL, 'uses disposable local Redis')
		test.setTimeout(60_000)
		expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(process.env.REDIS_URL).hostname)
		const client = createRedisClient({ url: process.env.REDIS_URL })
		const observer = client.redis.duplicate()
		const limiter = createRateLimit(client, {
			...DOCUMENT_BYTE_BUDGET, tenant: () => null, keyBy: ws => documentBudgetKey(rpcBudgetKey(ws))
		})
		const editor = await browser.newPage()
		const peer = await browser.newPage()
		const sockets = []
		const snapshot = () => client.redis.getBuffer('demos:collab-editor:doc:snapshot')
		let updates = 0
		let refusals = 0
		editor.on('websocket', ws => ws.on('framereceived', ({ payload }) => {
			for (const event of parseWsEnvelopes(payload)) {
				if (event?.topic === 'demos:document-write' && event.event === 'refused') refusals++
			}
		}))
		try {
			const cookie = await visitor(playwright, INSTANCE_A)
			await editor.context().addCookies([{ name: 'identity', value: cookie.split('=')[1], url: INSTANCE_A }])
			const { ws } = await connect(INSTANCE_A, cookie, sockets)
			const user = await callRpc(ws, 'demos/chaos/myChaosState', [])
			const subject = { getUserData: () => user }
			await Promise.all([openAt(editor, INSTANCE_A), openAt(peer, INSTANCE_B)])
			// A pattern observer stays out of the cluster's subscriber census.
			observer.on('pmessage', (_pattern, _channel, raw) => {
				const envelope = JSON.parse(raw)
				if (envelope.k === 'u' && envelope.t?.startsWith('demos:collab-editor:doc:')) updates++
			})
			await observer.psubscribe(client.key('crdt:events'))
			const previous = await snapshot()
			const input = editor.getByTestId('collab-offset-textarea')
			const accepted = 'saved-' + Date.now()
			await input.fill(accepted)
			await expectDocument(peer, accepted)
			await expect.poll(() => updates).toBeGreaterThan(0)
			await expect.poll(snapshot).not.toEqual(previous)
			const stored = await snapshot()
			expect(stored?.length).toBeGreaterThan(0)
			const relayed = updates

			// A single oversized paste, then two individually valid edits from
			// the same visitor with no remaining byte allowance.
			await input.fill(String.fromCharCode(0x4e00).repeat(3000))
			await expect(editor.getByTestId('collab-error')).toContainText('byte limit')
			await expectDocument(editor, accepted)
			const balance = await limiter.peek(subject)
			expect((await limiter.consume(subject, balance.remaining + 1)).remaining).toBe(0)
			for (const text of ['first refused', 'second refused']) {
				const before = refusals
				await input.fill(text)
				await expect.poll(() => refusals).toBe(before + 1)
				await expect(editor.getByTestId('document-refusal')).toContainText('Editing too quickly')
				await expectDocument(editor, accepted)
			}
			await expect(peer.getByTestId('collab-offset-panel')).toContainText('1 other person')
			// A briefly announced success is misleading even if the document
			// reload later removes it. Cover both the sender and its peer.
			for (const page of [editor, peer]) {
				await page.evaluate(() => {
					window.clearNotices = []
					new MutationObserver(() => {
						const notice = document.querySelector('[data-testid="reset-notice"]')
						if (notice) window.clearNotices.push(notice.textContent)
					}).observe(document.body, { childList: true, subtree: true })
				})
			}
			const beforeClear = refusals
			await confirmAndClick(editor.getByTestId('collab-clear'))
			await expect.poll(() => refusals).toBe(beforeClear + 1)
			await expectDocument(editor, accepted)
			// Observe beyond the document's 2s persistence debounce.
			await editor.waitForTimeout(2500)
			await expectDocument(peer, accepted)
			for (const page of [editor, peer]) expect(await page.evaluate(() => window.clearNotices)).toEqual([])
			expect(await snapshot()).toEqual(stored)
			expect(updates).toBe(relayed)

			// The same visitor's next accepted Clear must reach the peer
			// with its own attribution, even after the document remounts.
			await expect(editor.getByTestId('document-refusal')).toBeHidden({ timeout: 15_000 })
			const alias = (await editor.getByTestId('visitor-name').textContent()).trim()
			await confirmAndClick(editor.getByTestId('collab-clear'))
			await expectDocument(peer, '')
			await expect(peer.getByTestId('reset-notice')).toHaveText('Document cleared by ' + alias + '.')
		} finally {
			for (const ws of sockets) ws.terminate()
			await Promise.allSettled([editor.close(), peer.close(), observer.quit(), client.redis.quit()])
		}
	})

	test('a delayed clear notice survives intervening edits and stays for its full reading interval', async ({ browser }) => {
		const editor = await browser.newPage()
		const peer = await browser.newPage()
		let release
		try {
			await peer.clock.install()
			await peer.routeWebSocket(/\/ws(\?|$)/, socket => {
				const server = socket.connectToServer()
				server.onMessage(frame => {
					const reaction = parseWsEnvelopes(String(frame)).some(event =>
						event?.topic === 'demos:collab-editor:offset:reactions' && event.event === 'reaction')
					if (reaction) release = () => socket.send(frame)
					else socket.send(frame)
				})
			})
			await Promise.all([openAt(editor, INSTANCE_A), openAt(peer, INSTANCE_B)])
			await expect(peer.getByTestId('collab-offset-panel')).toContainText('1 other person')
			const input = editor.getByTestId('collab-offset-textarea')
			const alias = (await editor.getByTestId('visitor-name').textContent()).trim()
			const notice = peer.getByTestId('reset-notice')
			await input.fill('Before clear')
			await expectDocument(peer, 'Before clear')
			await peer.clock.pauseAt(new Date(await peer.evaluate(() => Date.now() + 1000)))
			await confirmAndClick(editor.getByTestId('collab-clear'))
			await expectDocument(peer, '')
			await expect.poll(() => typeof release).toBe('function')
			await input.fill('New text')
			await expectDocument(peer, 'New text')
			await expect(notice).toHaveCount(0)
			await peer.clock.fastForward(2_000)
			release()
			// The room stream flushes events on the next animation frame.
			// Stop the clock as soon as the notice starts its own timer.
			await expect.poll(async () => {
				await peer.clock.runFor(1)
				return notice.isVisible()
			}, { intervals: [10] }).toBe(true)
			await expect(notice).toHaveText('Document cleared by ' + alias + '.')
			await input.fill('New text continued')
			await expectDocument(peer, 'New text continued')
			await peer.clock.fastForward(14_999)
			await expect(notice).toHaveText('Document cleared by ' + alias + '.')
			await peer.clock.fastForward(1)
			await expect(notice).toHaveCount(0)
		} finally {
			await Promise.allSettled([editor.close(), peer.close()])
		}
	})

	test('a visitor opening an empty replica hydrates text written elsewhere inside the persist debounce window', async ({ browser }) => {
		test.setTimeout(90_000)
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await openAt(a, INSTANCE_A)
			// Pre-warm B's browser context on INSTANCE_B's home route (not the editor)
			// so INSTANCE_B holds zero editor clients while B's navigation into the
			// editor completes well inside the 2000 ms CRDT persist debounce window.
			await b.goto(`${INSTANCE_B}/`)
			await waitForWS(b)

			await confirmAndClick(a.getByTestId('collab-clear'))
			await expectDocument(a, '')

			const known = `cold-replica-${Date.now()} TARGET`
			const writtenAt = Date.now()
			await a.getByTestId('collab-offset-textarea').fill(known)
			await expectDocument(a, known)

			// No further write occurs on A after this point. B lands on a replica with
			// no editor client and must sync inside the 2000 ms persist debounce window,
			// then hydrate the full text and exact character count.
			await openAt(b, INSTANCE_B)
			const syncElapsedMs = Date.now() - writtenAt
			expect(syncElapsedMs, 'cold replica synced past the 2000ms CRDT persist debounce window').toBeLessThan(2000)
			await expectDocument(b, known)
			await expect(a.getByTestId('collab-error')).toHaveCount(0)
			await expect(b.getByTestId('collab-error')).toHaveCount(0)
		} finally {
			await confirmAndClick(a.getByTestId('collab-clear'), { timeout: 2_000 }).catch(() => {})
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})

	test('a late visitor on another replica receives selections published before it joined in both modes', async ({ browser }) => {
		test.setTimeout(90_000)
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_C })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const aSelectionUpdates = trackSelectionUpdates(a)
		const bSelectionUpdates = trackSelectionUpdates(b)
		try {
			await openAt(a, INSTANCE_A)
			const nameA = (await a.locator('.navbar .font-medium').textContent())?.trim() || ''
			expect(nameA.length).toBeGreaterThan(0)

			await confirmAndClick(a.getByTestId('collab-clear'))
			await expectDocument(a, '')

			const initial = 'alpha TARGET omega'
			await a.getByTestId('collab-offset-textarea').fill(initial)
			await expectDocument(a, initial)

			// Publish both selection ranges while A is the only connected editor, then
			// wait for INSTANCE_A to echo both :presence updates back to A. The server
			// awaits sticky roster persistence in Redis strictly before publishing those
			// echoes, so observing both proves both selections are durable before B opens.
			await selectRange(a.getByTestId('collab-offset-textarea'), 6, 12)
			const localOffset = a.locator('[data-testid="collab-offset-selection-row"][data-local="true"]')
			await expect(localOffset).toContainText('[6, 12)', { timeout: 10_000 })
			await expect(localOffset).toContainText('"TARGET"')
			await expect.poll(
				() => aSelectionUpdates.some((e) => e.topic === 'demos:collab-editor:offset:presence' && e.data.selection != null),
				{ timeout: 10_000 }
			).toBe(true)

			await selectRange(a.getByTestId('collab-crdt-textarea'), 6, 12)
			const localCrdt = a.locator('[data-testid="collab-crdt-selection-row"][data-local="true"]')
			await expect(localCrdt).toContainText('[6, 12)', { timeout: 10_000 })
			await expect(localCrdt).toContainText('"TARGET"')
			await expect.poll(
				() => aSelectionUpdates.some((e) => e.topic === 'demos:collab-editor:crdt:presence' && e.data.selection != null),
				{ timeout: 10_000 }
			).toBe(true)

			// Open B on a different replica afterward with no further selection or edit on A.
			await openAt(b, INSTANCE_C)
			await expectDocument(b, initial)
			await expect(b.getByTestId('collab-offset-panel')).toContainText('1 other person', { timeout: 15_000 })
			await expect(b.getByTestId('collab-crdt-panel')).toContainText('1 other person', { timeout: 15_000 })

			const remoteOffset = b.locator('[data-testid="collab-offset-selection-row"][data-local="false"]')
			const remoteCrdt = b.locator('[data-testid="collab-crdt-selection-row"][data-local="false"]')
			await expect(remoteOffset).toHaveCount(1, { timeout: 15_000 })
			await expect(remoteOffset).toContainText(nameA)
			await expect(remoteOffset).toContainText('[6, 12)')
			await expect(remoteOffset).toContainText('"TARGET"')
			await expect(remoteCrdt).toHaveCount(1, { timeout: 15_000 })
			await expect(remoteCrdt).toContainText(nameA)
			await expect(remoteCrdt).toContainText('[6, 12)')
			await expect(remoteCrdt).toContainText('"TARGET"')
			// Confirm both ranges arrived through the initial presence snapshot rather
			// than a delayed live broadcast after B subscribed.
			expect(bSelectionUpdates).toHaveLength(0)

			// Verify the pre-join CRDT selection arrived as a live anchor rather than
			// static offsets: a prefix edit from B leaves offset drifted and CRDT glued.
			const prefixed = `PREFIX ${initial}`
			await b.getByTestId('collab-offset-textarea').fill(prefixed)
			await expectDocument(b, prefixed)
			await expect(remoteOffset).toContainText('[6, 12)', { timeout: 15_000 })
			await expect(remoteOffset).toContainText('" alpha"')
			await expect(remoteCrdt).toContainText('[13, 19)', { timeout: 15_000 })
			await expect(remoteCrdt).toContainText('"TARGET"')
			await expect(a.getByTestId('collab-error')).toHaveCount(0)
			await expect(b.getByTestId('collab-error')).toHaveCount(0)
		} finally {
			await confirmAndClick(a.getByTestId('collab-clear'), { timeout: 2_000 }).catch(() => {})
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})

	test('edits converge in both directions and a late visitor hydrates the final document', async ({ browser }) => {
		test.setTimeout(90_000)
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await openAt(a, INSTANCE_A)
			await openAt(b, INSTANCE_B)

			// The document persists globally, so establish a known baseline before
			// making claims about cross-replica values and character counts.
			await confirmAndClick(a.getByTestId('collab-clear'))
			for (const page of [a, b]) {
				await expect(page.getByTestId('collab-offset-textarea')).toHaveValue('', { timeout: 10_000 })
				await expect(page.getByTestId('collab-crdt-textarea')).toHaveValue('', { timeout: 10_000 })
				await expect(page.getByTestId('collab-doc-length')).toHaveText('0 chars', { timeout: 10_000 })
			}

			const initial = 'alpha TARGET omega'
			await a.getByTestId('collab-offset-textarea').fill(initial)
			for (const page of [a, b]) {
				await expect(page.getByTestId('collab-offset-textarea')).toHaveValue(initial, { timeout: 10_000 })
				await expect(page.getByTestId('collab-crdt-textarea')).toHaveValue(initial, { timeout: 10_000 })
				await expect(page.getByTestId('collab-doc-length')).toHaveText(`${initial.length} chars`, { timeout: 10_000 })
			}

			// Reverse direction proves B is not merely rendering A's local echo.
			const prefixed = `PREFIX ${Date.now()} ${initial}`
			await b.getByTestId('collab-offset-textarea').fill(prefixed)
			for (const page of [a, b]) {
				await expect(page.getByTestId('collab-offset-textarea')).toHaveValue(prefixed, { timeout: 10_000 })
				await expect(page.getByTestId('collab-crdt-textarea')).toHaveValue(prefixed, { timeout: 10_000 })
				await expect(page.getByTestId('collab-doc-length')).toHaveText(`${prefixed.length} chars`, { timeout: 10_000 })
			}
			// A new visitor on A must hydrate B's last edit without another edit
			// or a browser cache from either of the connected participants.
			const lateContext = await browser.newContext({ baseURL: INSTANCE_A })
			try {
				const late = await lateContext.newPage()
				await openAt(late, INSTANCE_A)
				await expect(late.getByTestId('collab-offset-textarea')).toHaveValue(prefixed)
				await expect(late.getByTestId('collab-crdt-textarea')).toHaveValue(prefixed)
				await expect(late.getByTestId('collab-doc-length')).toHaveText(`${prefixed.length} chars`)
				await expect(late.getByTestId('collab-error')).toHaveCount(0)
			} finally { await lateContext.close() }
			await expect(a.getByTestId('collab-error')).toHaveCount(0)
			await expect(b.getByTestId('collab-error')).toHaveCount(0)
		} finally {
			await confirmAndClick(a.getByTestId('collab-clear'), { timeout: 2_000 }).catch(() => {})
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})

	test('remote offset and CRDT selections converge with different edit semantics', async ({ browser }) => {
		test.setTimeout(90_000)
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await openAt(a, INSTANCE_A)
			await openAt(b, INSTANCE_B)

			// Presence in both fixed rooms is the readiness gate for remote
			// selection delivery; document sync alone does not prove it.
			// Soft asserts so one dead panel does not mask the other three -
			// which room/replica combination fails is the diagnostic.
			await expect.soft(a.getByTestId('collab-offset-panel')).toContainText('1 other person', { timeout: 15_000 })
			await expect.soft(a.getByTestId('collab-crdt-panel')).toContainText('1 other person', { timeout: 15_000 })
			await expect.soft(b.getByTestId('collab-offset-panel')).toContainText('1 other person', { timeout: 15_000 })
			await expect.soft(b.getByTestId('collab-crdt-panel')).toContainText('1 other person', { timeout: 15_000 })
			if (test.info().errors.length > 0) {
				throw new Error(`presence gate failed on ${test.info().errors.length}/4 panels; aborting before selection asserts`)
			}

			await confirmAndClick(a.getByTestId('collab-clear'))
			await expect(b.getByTestId('collab-offset-textarea')).toHaveValue('', { timeout: 10_000 })
			const initial = 'alpha TARGET omega'
			await a.getByTestId('collab-offset-textarea').fill(initial)
			await expect(b.getByTestId('collab-crdt-textarea')).toHaveValue(initial, { timeout: 10_000 })

			// Each selection mode is its own multiplayer room, so A must publish
			// the same [6, 12) range from both textareas. B is the remote viewer.
			await selectRange(a.getByTestId('collab-offset-textarea'), 6, 12)
			await selectRange(a.getByTestId('collab-crdt-textarea'), 6, 12)
			const offsetRow = b.getByTestId('collab-offset-selection-row')
			const crdtRow = b.getByTestId('collab-crdt-selection-row')
			await expect(offsetRow).toContainText('[6, 12)', { timeout: 15_000 })
			await expect(offsetRow).toContainText('"TARGET"')
			await expect(crdtRow).toContainText('[6, 12)', { timeout: 15_000 })
			await expect(crdtRow).toContainText('"TARGET"')

			// B inserts seven characters before the selected word. Raw offsets
			// remain frozen on [6, 12) and now select " alpha"; CRDT anchors move
			// to [13, 19) and stay glued to TARGET.
			const prefixed = `PREFIX ${initial}`
			await b.getByTestId('collab-offset-textarea').fill(prefixed)
			for (const page of [a, b]) {
				await expect(page.getByTestId('collab-offset-textarea')).toHaveValue(prefixed, { timeout: 10_000 })
				await expect(page.getByTestId('collab-crdt-textarea')).toHaveValue(prefixed, { timeout: 10_000 })
				await expect(page.getByTestId('collab-doc-length')).toHaveText(`${prefixed.length} chars`, { timeout: 10_000 })
			}
			await expect(offsetRow).toContainText('[6, 12)', { timeout: 15_000 })
			await expect(offsetRow).toContainText('" alpha"')
			await expect(crdtRow).toContainText('[13, 19)', { timeout: 15_000 })
			await expect(crdtRow).toContainText('"TARGET"')
			await expect(a.getByTestId('collab-error')).toHaveCount(0)
			await expect(b.getByTestId('collab-error')).toHaveCount(0)
		} finally {
			await confirmAndClick(a.getByTestId('collab-clear'), { timeout: 2_000 }).catch(() => {})
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})
})
