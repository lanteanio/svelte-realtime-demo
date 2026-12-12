import { expect, test } from '@playwright/test'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { boardNotes, createFreshBoard, createNoteAt, editNote, expectOnline, moveBoardCursor, openBoard } from './board-helpers.js'
import { expectCursorAt } from './cursor-helpers.js'
import { startBoardMeasurements, withBackgroundTab } from './board-hour-browser.js'

const MINUTE = 60000
const CADENCE = 15000
const minutes = Number(process.env.BOARD_HOUR_MINUTES ?? 60)
if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new Error('BOARD_HOUR_MINUTES must be an integer from 1 to 60')

test('two-peer board interaction across tab visibility and reconnect', async ({ page: a, baseURL }, testInfo) => {
	test.setTimeout((minutes + 5) * MINUTE)
	if (process.env.LOCAL_E2E !== '1') throw new Error('Use the disposable local board-hour harness')
	const origins = [baseURL, process.env.INSTANCE_B].map(value => assertSafeE2ETarget(value, { ALLOW_REMOTE_E2E: '0' }).origin)
	expect(origins[0]).not.toBe(origins[1])
	const destination = resolve(process.env.BOARD_HOUR_REPORT || `test-results/board-hour-${Date.now()}.jsonl`)
	await mkdir(dirname(destination), { recursive: true })
	const log = async event => {
		const line = JSON.stringify(event)
		await appendFile(destination, line + '\n')
		console.log('BOARD_HOUR ' + line)
	}
	console.log('Board observation report: ' + destination)
	await withBackgroundTab(async (b, hide) => {
		const primary = a.context()
		const header = { type: 'start', startedAt: new Date().toISOString(), chromium: primary.browser().version(), cadenceMs: CADENCE, minutes }
		await writeFile(destination, JSON.stringify(header) + '\n', { flag: 'wx' })
		const socketCount = page => page.evaluate(() => window['__boardSocketOpens'])
		await Promise.all([a, b].map(page => page.addInitScript(() => {
			// Chromium can leave an established loopback WebSocket alive when
			// setOffline(true) blocks new connections. Drop that transport too.
			// Keep no payloads or strong reference to a closed socket.
			let active
			window['__boardSocketOpens'] = 0
			window['__boardSocketCloses'] = 0
			window.WebSocket = new Proxy(window.WebSocket, {
				construct(target, args, newTarget) {
					const socket = Reflect.construct(target, args, newTarget)
					if (new URL(socket.url).pathname === '/ws') {
						active = new WeakRef(socket)
						socket.addEventListener('open', () => window['__boardSocketOpens']++, { once: true })
						socket.addEventListener('close', event => {
							window['__boardSocketCloses']++
							window['__boardLastClose'] = { code: event.code, at: Math.round(performance.now()) }
						}, { once: true })
					}
					return socket
				}
			})
			window['__closeObservedBoardSocket'] = () => {
				const socket = active?.deref()
				if (socket?.readyState !== WebSocket.OPEN) return false
				socket.close(4000, 'local board observation')
				return true
			}
		})))
		await b.setViewportSize({ width: 1400, height: 900 })
		const path = await createFreshBoard(a, 'Board observation ' + Date.now(), origins[0])
		await openBoard(b, origins[1] + path)
		for (const [x, y] of [[70, 60], [350, 60], [630, 60], [70, 320], [350, 320], [630, 320]]) {
			const note = await createNoteAt(a, x, y)
			await editNote(note, `Note at ${x},${y}`)
		}
		await expect(boardNotes(b)).toHaveCount(6)
		await Promise.all([expectOnline(a, 2), expectOnline(b, 2)])
		const text = page => boardNotes(page).first().locator('p')
		const origin = await a.evaluate(() => performance.timeOrigin)
		const connection = a.locator('[aria-label^="Connection status:"]')
		const collect = await Promise.all([a, b].map(startBoardMeasurements))
		const secondaryOrigin = await b.evaluate(() => performance.timeOrigin)
		const expectedOpens = await Promise.all([a, b].map(socketCount))
		expect(expectedOpens).toEqual([1, 1])
		const missing = new Set()
		const rosterSize = value => Number(value.match(/^(\d+) on this board$/)?.[1] ?? -1)
		async function checkRoster(page, index) {
			const label = page.getByTestId('board-presence-count')
			const expected = '2 on this board'
			const value = await label.innerText()
			if (value === expected) missing.delete(index)
			else if (!missing.has(index)) {
				// Fail the run on the first persistent loss per browser and
				// episode. Keep measuring until recovery instead of spending
				// each subsequent 15-second round waiting on the same error.
				await expect.soft(label, `browser ${index + 1} roster`).toHaveText(expected, { timeout: 15000 })
				if (await label.innerText() !== expected) missing.add(index)
			}
			return rosterSize(value)
		}
		let sequence = 0
		let latest = 'Background edit'
		async function resume(show, minimumHiddenMs) {
			b = await show()
			expect(await b.evaluate(() => performance.timeOrigin)).toBe(secondaryOrigin)
			await expect.poll(() => b.evaluate(() => document.visibilityState)).toBe('visible')
			const interval = await b.evaluate(() => window['__boardInterval']())
			expect(interval.state).toBe('visible')
			expect(interval.hiddenMs).toBeGreaterThan(minimumHiddenMs)
			await expect(text(b)).toHaveText(latest, { timeout: 15000 })
			await Promise.all([expectOnline(a, 2), expectOnline(b, 2)])
			missing.clear()
			const opens = await socketCount(b)
			expect(opens).toBeLessThanOrEqual(expectedOpens[1] + 1)
			expectedOpens[1] = opens
			await log({ type: 'visibility', minimumHiddenMs, interval, opens })
			collect[1] = await startBoardMeasurements(b)
		}
		const show = await hide(b)
		await Promise.all([editNote(boardNotes(a).first(), latest), delay(3000)])
		await resume(show, 500)
		async function reconnect() {
			const before = await text(a).innerText()
			await expect(connection).toHaveAttribute('aria-label', 'Connection status: Live updates connected')
			expect(await socketCount(a)).toBe(expectedOpens[0])
			await primary.setOffline(true)
			try {
				await a.evaluate(() => window['__closeObservedBoardSocket']())
				await expect(connection).not.toHaveAttribute('aria-label', 'Connection status: Live updates connected', { timeout: 15000 })
				latest = 'Offline edit ' + ++sequence
				await editNote(boardNotes(b).first(), latest)
				await expect(text(a)).toHaveText(before)
			} finally { await primary.setOffline(false) }
			await expect(connection).toHaveAttribute('aria-label', 'Connection status: Live updates connected', { timeout: 30000 })
			await expect(text(a)).toHaveText(latest, { timeout: 15000 })
			expect(await a.evaluate(() => performance.timeOrigin)).toBe(origin)
			expect(await socketCount(a)).toBe(++expectedOpens[0])
			await Promise.all([expectOnline(a, 2), expectOnline(b, 2)])
			missing.clear()
		}

		await moveBoardCursor(a, 570, 160)
		await expectCursorAt(b, 570, 160, { timeout: 15000 })
		await moveBoardCursor(b, 340, 255)
		await expectCursorAt(a, 340, 255, { timeout: 15000 })
		await reconnect()
		const samples = [[], []]
		const start = performance.now()
		await log({ type: 'baseline', clients: await Promise.all(collect.map(read => read())) })
		let round = 0
		let restore
		for (let minute = 0; minute < minutes; minute++) {
			const phase = minute < 20 ? 'foreground' : minute < 30 ? 'B-background' : minute < 45 ? 'both-foreground' : 'after-reconnect'
			if (minute === 20) restore = await hide(b)
			if (minute === 30) {
				await resume(restore, 9 * MINUTE)
				restore = undefined
			}
			if (minute === 45) {
				const since = performance.now()
				await reconnect()
				await log({ type: 'reconnect', elapsedMs: Math.round(performance.now() - start), recoveryMs: Math.round(performance.now() - since) })
			}
			const until = start + (minute + 1) * MINUTE
			const edits = [0, 0]
			const rosters = []
			const editToPeerMs = []
			const cursorToPeerMs = []
			while (performance.now() < until) {
				const nextRound = performance.now() + CADENCE
				const from = phase === 'B-background' ? 0 : round % 2
				const [author, peer] = from === 0 ? [a, b] : [b, a]
				latest = 'Board edit ' + ++sequence
				const editStart = performance.now()
				try {
					await editNote(boardNotes(author).first(), latest)
				} catch (error) {
					// The editor closes before a save has been confirmed. Keep
					// transport and replica health at failure, without note text,
					// close reasons, URLs or a full hour of socket payloads.
					const clients = await Promise.all([a, b].map(page => page.evaluate(() => ({
						opens: window['__boardSocketOpens'],
						closes: window['__boardSocketCloses'],
						lastClose: window['__boardLastClose'] ?? null,
						connected: !!document.querySelector('[aria-label="Connection status: Live updates connected"]'),
						degraded: document.body.innerText.includes('Real-time updates paused, reconnecting...'),
						visible: document.visibilityState === 'visible'
					})).catch(() => null)))
					await log({ type: 'edit-failure', minute: minute + 1, phase, sequence, author: from + 1,
						elapsedMs: Math.round(performance.now() - start), at: new Date().toISOString(), clients })
					throw error
				}
				edits[from]++
				if (phase !== 'B-background') {
					await expect(text(peer)).toHaveText(latest, { timeout: 15000 })
					editToPeerMs.push(Math.round(performance.now() - editStart))
				}
				const aX = round % 2 ? 340 : 570
				const aStart = performance.now()
				await moveBoardCursor(a, aX, 160)
				if (phase !== 'B-background') {
					await expectCursorAt(b, aX, 160, { timeout: 15000 })
					cursorToPeerMs.push(Math.round(performance.now() - aStart))
					const bX = round % 2 ? 570 : 340
					const bStart = performance.now()
					await moveBoardCursor(b, bX, 255)
					await expectCursorAt(a, bX, 255, { timeout: 15000 })
					cursorToPeerMs.push(Math.round(performance.now() - bStart))
					rosters.push(await Promise.all([checkRoster(a, 0), checkRoster(b, 1)]))
				} else {
					const count = await a.getByTestId('board-presence-count').innerText()
					rosters.push([rosterSize(count)])
				}
				round++
				await delay(Math.max(0, Math.min(until, nextRound) - performance.now()))
			}
			const clients = await Promise.all((restore ? collect.slice(0, 1) : collect).map(read => read()))
			const opens = await Promise.all((restore ? [a] : [a, b]).map(socketCount))
			await log({ type: 'minute', minute: minute + 1, elapsedMs: Math.round(performance.now() - start), phase, edits, rosters, editToPeerMs, cursorToPeerMs, opens, clients })
			expect(opens).toEqual(expectedOpens.slice(0, clients.length))
			for (const [index, sample] of clients.entries()) {
				samples[index].push(sample)
				expect(Number.isFinite(sample.taskMs)).toBe(true)
				expect(sample.jsHeapUsedBytes).toBeGreaterThan(0)
				expect(sample.state).toBe('visible')
				expect(sample.frames).toBeGreaterThan(0)
				expect(sample.truncatedIntervals).toBe(0)
				// Leave at least half the main thread available. Three 60 Hz
				// refresh intervals is also the long-task threshold.
				const label = `minute ${minute + 1}, browser ${index + 1}`
				expect.soft(sample.visibleMs / sample.frames, label + ' mean frame interval').toBeLessThanOrEqual(50)
				expect.soft(sample.frameP95Ms, label + ' frame p95').toBeLessThanOrEqual(50)
				expect.soft(sample.taskMs, label + ' main-thread ms').toBeLessThan(sample.visibleMs / 2)
			}
			expect(edits[0] + edits[1]).toBeGreaterThan(0)
		}
		// Compare non-overlapping low-water marks, allowing temporary GC
		// peaks but less than one additional board's worth of retained state.
		for (const [index, history] of samples.entries()) {
			if (history.length < 10) continue
			for (const key of ['jsHeapUsedBytes', 'nodes', 'jsEventListeners']) {
				const low = group => Math.min(...group.map(sample => sample[key]))
				const before = low(history.slice(0, 5))
				const after = low(history.slice(-5))
				expect.soft(after, `browser ${index + 1} retained ${key}`).toBeLessThan(2 * before)
			}
		}
		if (restore) await resume(restore, 0)
		await expect(text(b)).toHaveText(latest, { timeout: 15000 })
		await Promise.all([expectOnline(a, 2), expectOnline(b, 2)])
		await log({ type: 'complete', elapsedMs: Math.round(performance.now() - start), rounds: round, failedAssertions: testInfo.errors.length })
	})
	testInfo.annotations.push({ type: 'board-observation', description: destination })
})
