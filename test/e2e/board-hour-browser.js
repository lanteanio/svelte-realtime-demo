import { chromium } from '@playwright/test'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * Playwright keeps attached pages focused even behind another tab. Detach
 * the observer while Chromium shows a blank tab. The board keeps running
 * in its original document and records the browser's own visibility events.
 */
export async function withBackgroundTab(run) {
	const profile = await mkdtemp(join(tmpdir(), 'srd-board-chrome-'))
	const child = spawn(chromium.executablePath(), [
		'--headless=new', '--disable-dev-shm-usage',
		...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
		'--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
		'--user-data-dir=' + profile, 'about:blank'
	], { stdio: 'ignore', windowsHide: true })
	const exited = new Promise(resolve => child.once('exit', () => resolve(true)))
	const waitForExit = ms => Promise.race([exited, delay(ms, false, { ref: false })])
	let spawnError
	child.once('error', error => { spawnError = error })
	let driver
	let port
	let failed = false
	async function attach() {
		driver = await chromium.connectOverCDP('http://127.0.0.1:' + port, { noDefaults: true, timeout: 15000 })
		return driver.contexts()[0]
	}
	try {
		const deadline = performance.now() + 15000
		while (!port && performance.now() < deadline && child.exitCode === null && !spawnError) {
			const endpoint = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(error => {
				if (error.code !== 'ENOENT') throw error
				return ''
			})
			port = Number(endpoint.split('\n')[0])
			if (!port) await delay(100)
		}
		if (spawnError) throw spawnError
		if (!Number.isInteger(port) || port < 1) throw new Error('Chrome did not publish its local debugging port')
		async function hide(page) {
			const target = page.url()
			const size = page.viewportSize()
			const cover = await page.context().newPage()
			await cover.bringToFront()
			await driver.close()
			return async () => {
				const context = await attach()
				const board = context.pages().find(tab => tab.url() === target)
				if (!board) throw new Error('Background board disappeared')
				await board.bringToFront()
				await board.setViewportSize(size)
				for (const tab of context.pages()) if (tab !== board) await tab.close()
				return board
			}
		}
		await run((await attach()).pages()[0], hide)
	} catch (error) {
		failed = true
		throw error
	} finally {
		try {
			if (driver && !driver.isConnected() && child.exitCode === null && child.signalCode === null) {
				await attach().catch(() => {})
			}
			if (driver?.isConnected()) {
				const close = driver.newBrowserCDPSession().then(cdp => cdp.send('Browser.close')).catch(() => {})
				await Promise.race([close, delay(2000, undefined, { ref: false })])
			}
			if (child.pid && !await waitForExit(5000)) {
				child.kill('SIGKILL')
				if (!await waitForExit(15000)) throw new Error('Owned Chrome process did not exit')
			}
			await rm(profile, { recursive: true, force: true, maxRetries: 5 })
		} catch (error) {
			if (!failed) throw error
			console.error('Browser cleanup also failed', error)
		}
	}
}

/** Read one independent interval at a time. No forced garbage collection. */
export async function startBoardMeasurements(page) {
	const cdp = await page.context().newCDPSession(page)
	await cdp.send('Performance.enable')
	await page.evaluate(() => {
		if (window['__boardInterval']) return
		let previousFrame
		let intervals = []
		let truncatedIntervals = 0
		let longTasks = 0, longTaskMs = 0, longestTaskMs = 0
		const recordTasks = entries => {
			for (const entry of entries) {
				longTasks++
				longTaskMs += entry.duration
				longestTaskMs = Math.max(longestTaskMs, entry.duration)
			}
		}
		const observer = new PerformanceObserver(list => recordTasks(list.getEntries()))
		observer.observe({ type: 'longtask' })
		const tick = timestamp => {
			if (previousFrame !== undefined) {
				if (intervals.length < 16384) intervals.push(timestamp - previousFrame)
				else truncatedIntervals++
			}
			previousFrame = timestamp
			requestAnimationFrame(tick)
		}
		requestAnimationFrame(tick)
		let state = document.visibilityState
		let last = performance.now()
		let visibleMs = 0, hiddenMs = 0
		const account = () => {
			const now = performance.now()
			if (state === 'visible') visibleMs += now - last
			else hiddenMs += now - last
			last = now
			state = document.visibilityState
		}
		document.addEventListener('visibilitychange', () => { account(); previousFrame = undefined })
		window['__boardInterval'] = () => {
			account()
			recordTasks(observer.takeRecords())
			intervals.sort((a, b) => a - b)
			const q = p => intervals.length ? +intervals[Math.ceil(intervals.length * p) - 1].toFixed(2) : null
			const result = { state, visibleMs: Math.round(visibleMs), hiddenMs: Math.round(hiddenMs),
				frames: intervals.length, truncatedIntervals, frameP50Ms: q(0.5), frameP95Ms: q(0.95), frameP99Ms: q(0.99), maxFrameMs: q(1),
				longTasks, longTaskMs, longestTaskMs }
			intervals = []
			visibleMs = hiddenMs = longTasks = longTaskMs = longestTaskMs = truncatedIntervals = 0
			return result
		}
	})
	const metrics = async () => {
		const { metrics } = await cdp.send('Performance.getMetrics')
		return Object.fromEntries(metrics.map(({ name, value }) => [name, value]))
	}
	let previous = await metrics()
	return async () => {
		const [render, current, heap, dom] = await Promise.all([
			page.evaluate(() => window['__boardInterval']()), metrics(), cdp.send('Runtime.getHeapUsage'), cdp.send('Memory.getDOMCounters')
		])
		const delta = name => Math.round((current[name] - previous[name]) * 1000)
		const sample = { ...render, taskMs: delta('TaskDuration'), scriptMs: delta('ScriptDuration'),
			layoutMs: delta('LayoutDuration'), recalcStyleMs: delta('RecalcStyleDuration'),
			jsHeapUsedBytes: heap.usedSize, jsHeapTotalBytes: heap.totalSize, ...dom }
		previous = current
		return sample
	}
}
