import { test, expect } from '@playwright/test'
import { confirmAndClick, expectTouchTarget, openTouchPage, waitForWS } from './helpers.js'

test.describe.configure({ mode: 'serial' })

const NUMERIC_FIELDS = ['subscriber-ratio', 'publish-rate', 'memory-mb', 'backpressured-conns']

async function open(page) {
	await page.goto('/demos/pressure')
	await waitForWS(page)
	await expect(page.getByTestId('reason')).not.toHaveText('...', { timeout: 10_000 })
}

async function clear(page) {
	// The clear control is honestly disabled when the log is already empty.
	if (await page.getByTestId('shed-row').count() > 0) {
		await confirmAndClick(page.getByTestId('clear-shed'))
	}
	await expect(page.getByTestId('shed-log')).toContainText('No shed decisions yet')
	await expect(page.getByTestId('shed-row')).toHaveCount(0)
}

async function runLoad(page, count) {
	const button = page.getByTestId(`load-${count}`)
	await button.click()
	if (count > 200) {
		await expect(button).toHaveText(`sending +${count}...`)
		for (const id of [100, 1000, 5000]) await expect(page.getByTestId(`load-${id}`)).toBeDisabled()
	}
	await expect(page.getByTestId('last-burst')).toContainText(`sent +${count} events`, { timeout: 8_000 })
	await expect(page.getByTestId('last-burst')).toHaveText(/Replica (?:[\w-]+|unavailable) (?:shed background work|kept background work)/)
	await expect(button).toBeEnabled()
	return Number(await page.getByTestId('publish-rate').textContent())
}

test.describe('/demos/pressure', () => {
	test('shows missing and stale samples without recording them as fresh publish rates', async ({ page }) => {
		let mode = 'fresh'
		let staleCount = 0
		await page.routeWebSocket(/\/ws(\?|$)/, (socket) => {
			const server = socket.connectToServer()
			server.onMessage((payload) => {
				let frame
				try { frame = JSON.parse(String(payload)) } catch { socket.send(payload); return }
				// A batch may name its items' shared topic and event once, on itself;
				// its items inherit them. Samples are rewritten in place.
				function setSample(value, topic, event) {
					if (Array.isArray(value)) { value.forEach((item) => setSample(item, topic, event)); return }
					if (!value || typeof value !== 'object') return
					if (value.batch) setSample(value.batch)
					if (value.events) { setSample(value.events, value.topic, value.event); return }
					if ((value.topic ?? topic) !== 'demos:pressure:tick' || (value.event ?? event) !== 'set') return
					if (mode === 'unavailable') {
						value.data = { sampleStatus: 'unavailable', ts: null, instanceId: 'replica' }
					} else if (mode === 'stale') {
						value.data = { ...value.data, sampleStatus: 'stale', ts: 1_000_000, publishRate: 37 }
						staleCount++
					}
				}
				setSample(frame)
				socket.send(JSON.stringify(frame))
			})
		})
		await open(page)
		await expect(page.getByTestId('heap-pct')).toBeVisible()
		const live = page.getByTestId('sample-region')
		await expect(live).toHaveRole('status')
		await expect(live).toBeEmpty()
		const original = await live.elementHandle()
		mode = 'unavailable'
		const status = page.getByTestId('sample-status')
		await expect(status).toContainText('Pressure readings are unavailable')
		expect(await original.textContent()).toContain('Pressure readings are unavailable')
		await expect(page.getByTestId('pressure-scalar')).toHaveCount(0)
		await expect(page.getByTestId('heap-pct')).toHaveCount(0)
		const bars = page.getByTestId('sparkline').locator('.bg-primary')
		const before = await bars.count()
		mode = 'stale'
		await expect(status).toContainText('last successful reading')
		expect(await original.textContent()).toContain('last successful reading')
		const time = await page.evaluate(() => new Date(1_000_000).toLocaleTimeString())
		await expect(status).toContainText(time)
		await expect(page.getByTestId('publish-rate')).toHaveText('37')
		await expect.poll(() => staleCount).toBeGreaterThanOrEqual(2)
		await expect(bars).toHaveCount(before)
		mode = 'fresh'
		await expect(status).toHaveCount(0)
		expect(await original.evaluate(node => node.isConnected && !node.textContent.trim())).toBe(true)
		await expect(page.getByTestId('heap-pct')).toBeVisible()
		await expect.poll(() => bars.count()).toBeGreaterThan(before)
	})

	test('renders the complete live snapshot, bounded scalar, numeric telemetry, sparkline, and every control', async ({ page }) => {
		await open(page)
		await expect(page.getByRole('heading', { level: 1 })).toHaveText('Admission-shedding control panel')
		await expect(page.getByTestId('reason')).toHaveText(/^(NONE|MEMORY|PUBLISH_RATE|SUBSCRIBERS|BACKPRESSURE|CPU|PSI)$/)
		const pressure = page.getByTestId('pressure-value')
		await expect(pressure).toHaveAccessibleName('Current pressure')
		await expect(pressure).toHaveAttribute('max', '1')
		const value = Number(await pressure.getAttribute('value'))
		expect(value).toBeGreaterThanOrEqual(0)
		expect(value).toBeLessThanOrEqual(1)
		for (const id of NUMERIC_FIELDS) {
			// Assert the rendered TEXT is a number before comparing it. An empty
			// or missing readout stringifies to '' and Number('') is 0, so a bare
			// `>= 0` silently accepts a field that renders nothing at all.
			await expect(page.getByTestId(id)).toHaveText(/^\d+(\.\d+)?$/)
			expect(Number(await page.getByTestId(id).textContent())).toBeGreaterThanOrEqual(0)
		}
		await expect(page.getByTestId('heap-pct')).toHaveText(/^\d+%$/)
		await expect(page.getByTestId('max-buffered')).toHaveText(/^\d+KB$/)
		expect(['adapter', 'generated-load-dev']).toContain(await page.getByTestId('publish-rate').getAttribute('data-rate-source'))
		await expect.poll(() => page.getByTestId('sparkline').locator('div').count(), { timeout: 8_000 }).toBeGreaterThanOrEqual(2)
		await expect(page.getByTestId('spark-scale')).toHaveText(/\d+ events\/s/)
		await expect(page.getByTestId('spark-time')).toContainText('0 events/s')
		await expect(page.getByText('The deployed cutoff is 10,000 publishes per second per worker.')).toBeVisible()
		await expect(page.getByTestId('load-100')).toHaveText('+100')
		await expect(page.getByTestId('load-1000')).toHaveText('+1000')
		await expect(page.getByTestId('load-5000')).toHaveText('+5000 (cap)')
		await expect(page.getByTestId('simulate-shed')).toHaveText('Simulate shed')
		await expect(page.getByTestId('clear-shed')).toHaveText('Clear shed log')
	})

	test('each load control reports its exact conserved count and long bursts expose the busy state', async ({ page }) => {
		await open(page)
		await runLoad(page, 100)
		await runLoad(page, 1000)
		await runLoad(page, 5000)
		// Compare against a fixed floor, not against a rate read back out of the
		// product: `>= rate` where `rate` is itself the readout passes trivially
		// when the readout is stuck at 0, which is exactly the regression this
		// assertion is for. 6100 events were just sent, so the counter must have
		// moved well past zero regardless of the window it is averaged over.
		await expect.poll(async () => Number(await page.getByTestId('publish-rate').textContent()), { timeout: 6_000 })
			.toBeGreaterThan(0)
		expect(['adapter', 'generated-load-dev']).toContain(await page.getByTestId('publish-rate').getAttribute('data-rate-source'))
	})

	test('shed decisions stay newest-first live and after reload, and Clear removes every row', async ({ page }) => {
		await open(page)
		await clear(page)
		const rows = page.getByTestId('shed-row')
		const times = rows.locator(':scope > span:first-child')
		await page.getByTestId('simulate-shed').click()
		await expect(rows).toHaveCount(1)
		await expect(rows.first()).toContainText('simulateShed')
		await expect(rows.first()).toContainText('background')
		await expect(rows.first()).toContainText('PUBLISH_RATE')
		await expect(rows.first()).toContainText('simulated')
		const first = await times.first().innerText()

		// The displayed time is the only distinct field and has second precision.
		await page.waitForTimeout(1100)
		await page.getByTestId('simulate-shed').click()
		await expect(rows).toHaveCount(2)
		const second = await times.first().innerText()
		expect(second).not.toBe(first)
		await expect(times).toHaveText([second, first])
		await page.reload()
		await waitForWS(page)
		await expect(times).toHaveText([second, first])
		await clear(page)
	})

	test('two tabs receive the same shed creation and a remote Clear', async ({ browser }) => {
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await Promise.all([open(a), open(b)])
			await clear(a)
			await expect(b.getByTestId('shed-row')).toHaveCount(0)
			await a.getByTestId('simulate-shed').click()
			for (const page of [a, b]) {
				await expect(page.getByTestId('shed-row')).toHaveCount(1)
				await expect(page.getByTestId('shed-row').first()).toContainText('simulateShed')
				await expect(page.getByTestId('shed-row').first()).toContainText('simulated')
			}
			await clear(b)
			await expect(a.getByTestId('shed-row')).toHaveCount(0)
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})

	test('all five controls meet the 44px floor on a coarse-pointer rung', async ({ browser }) => {
		const { context, page } = await openTouchPage(browser)
		try {
			await open(page)
			// All five, not just the four the earlier sweep reached: Clear shed
			// log was relocated into the log header and kept its btn-sm dress.
			for (const id of ['load-100', 'load-1000', 'load-5000', 'simulate-shed', 'clear-shed']) {
				await expectTouchTarget(page.getByTestId(id))
			}
		} finally {
			await context.close()
		}
	})
})
