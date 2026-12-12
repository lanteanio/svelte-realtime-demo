import { test, expect } from '@playwright/test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { openTouchPage, waitForWS } from './helpers.js'

test('authorized scrape responses are private and cannot be stored', async ({ request }) => {
	const headers = { 'x-scrape-token': process.env.METRICS_SCRAPE_TOKEN }
	for (const url of ['/metrics', '/api/field-performance']) {
		const response = await request.get(url, { headers })
		expect(response.status(), url).toBe(200)
		expect(response.headers()['cache-control'], url).toBe('private, no-store')
		expect((await request.get(url)).status(), url).toBe(401)
	}
})

test('opt-in collection exports aggregate browser performance without identity fields', async ({ page, browser, baseURL }) => {
	const apiResponses = []
	page.on('response', response => {
		if (response.url().includes('/api/field-performance')) apiResponses.push([response.request().method(), response.status()])
	})
	page.on('pageerror', error => apiResponses.push(['pageerror', error.message]))
	const rejected = await page.request.post('/api/field-performance', {
		data: { schemaVersion: 1, identity: 'visitor-id' }
	})
	expect(rejected.status()).toBe(400)
	const direct = await page.request.post('/api/field-performance', {
		data: {
			schemaVersion: 1, device: 'tablet', connection: 'unknown',
			metrics: {
				lcp: { eligible: true, value: 1000 },
				inp: { eligible: false, value: null },
				cls: { eligible: true, value: 0 }
			}
		}
	})
	expect(direct.status()).toBe(202)

	async function openNavigation(target) {
		await target.goto(baseURL)
		await waitForWS(target)
		await target.waitForLoadState('networkidle')
	}
	async function finishNavigation(target) {
		const beacon = target.waitForResponse(response => response.url().includes('/api/field-performance') && response.request().method() === 'POST')
		const connection = await target.evaluate(() => {
			window.dispatchEvent(new PageTransitionEvent('pagehide'))
			return navigator.connection?.effectiveType ?? 'unknown'
		})
		const response = await beacon
		expect(response.status()).toBe(202)
		const headers = await response.request().allHeaders()
		expect(headers).not.toHaveProperty('cookie')
		expect(headers).not.toHaveProperty('referer')
		return connection
	}

	// No input on this navigation: Chromium cannot generate an eligible interaction.
	const passive = await openTouchPage(browser)
	try {
		await openNavigation(passive.page)
		await finishNavigation(passive.page)
	} finally {
		await passive.context.close()
	}

	await openNavigation(page)
	// A fast click may fall below the browser's Event Timing threshold.
	// Give this trusted click a measurable handler and independently observe when
	// Chromium reports it before the collector snapshots the navigation.
	const themeSwitch = page.locator('label.swap')
	await themeSwitch.evaluate(label => {
		label.addEventListener('click', () => {
			const until = performance.now() + 80
			while (performance.now() < until) { /* simulate synchronous click work */ }
		}, { once: true })
		const observer = new PerformanceObserver(list => {
			for (const entry of list.getEntries()) {
				if (entry.interactionId && entry.name === 'click') {
					label.dataset.observedClickMs = String(entry.duration)
					observer.disconnect()
					break
				}
			}
		})
		observer.observe({ type: 'event', durationThreshold: 40 })
	})
	await themeSwitch.click()
	await expect(themeSwitch).toHaveAttribute('data-observed-click-ms', /^\d+$/)
	const clickMs = Number(await themeSwitch.getAttribute('data-observed-click-ms'))
	expect(clickMs).toBeGreaterThanOrEqual(72)
	const connection = await finishNavigation(page)

	let output
	await expect.poll(async () => {
		const response = await page.request.get('/api/field-performance', {
			headers: { 'x-scrape-token': process.env.METRICS_SCRAPE_TOKEN }
		})
		if (response.status() !== 200) return 0
		output = await response.json()
		return output.segments.reduce((total, segment) => total + segment.navigationCount, 0)
	}).toBe(3, JSON.stringify(apiResponses))
	expect(output.schemaVersion).toBe(1)
	expect(output.datasetKind).toBe('test')
	expect(output.coverage.geography).toEqual(['unknown'])
	const passiveSegment = output.segments.find(row => row.device === 'mobile')
	expect(passiveSegment.navigationCount).toBe(1)
	expect(passiveSegment.metrics.inp).toEqual({ eligibleCount: 0, missingCount: 0, distribution: [] })
	const segment = output.segments.find(row => row.device === 'desktop')
	expect(segment.connection).toBe(connection)
	expect(segment.navigationCount).toBe(1)
	expect(segment.metrics.lcp.eligibleCount).toBe(1)
	expect(segment.metrics.inp.eligibleCount).toBe(1)
	expect(segment.metrics.inp.missingCount).toBe(0)
	expect(segment.metrics.inp.distribution).toHaveLength(1)
	expect(segment.metrics.inp.distribution[0].count).toBe(1)
	expect(segment.metrics.inp.distribution[0].value).toBeGreaterThanOrEqual(clickMs)
	expect(segment.metrics.cls.eligibleCount).toBe(1)
	expect(JSON.stringify(output)).not.toContain('identity')
	expect(JSON.stringify(output)).not.toContain('visitor-id')
})

test('field ingestion enforces its HTTP size, storage and budget contracts', async ({ request }) => {
	test.skip(process.env.LOCAL_E2E !== '1', 'sets counters only in the isolated local harness Redis')
	const endpoint = '/api/field-performance'
	const redisURL = process.env.REDIS_URL
	if (!redisURL || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(redisURL).hostname)) throw new Error('loopback Redis required')
	const client = createRedisClient({ url: redisURL, autoShutdown: false }).redis
	const data = {
		schemaVersion: 1, device: 'tablet', connection: '3g',
		metrics: {
			lcp: { eligible: true, value: 1001 }, inp: { eligible: false, value: null }, cls: { eligible: false, value: null }
		}
	}
	// The admission script uses Redis TIME. The browser runner can be on
	// the opposite side of a second or UTC boundary from its container.
	async function redisTime() {
		const [seconds, micros] = await client.time()
		return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000)
	}
	async function expectRefusal(windowMs) {
		const before = await redisTime()
		const response = await request.post(endpoint, { data })
		const after = await redisTime()
		expect(response.status()).toBe(429)
		const seconds = Number(response.headers()['retry-after'])
		// If the request straddles the boundary, either admitted window can answer.
		const windows = [...new Set([Math.floor(before / windowMs), Math.floor(after / windowMs)])]
		expect(windows.some(index => {
			const deadline = (index + 1) * windowMs
			return seconds >= Math.max(1, Math.ceil((deadline - after) / 1000)) &&
				seconds <= Math.max(1, Math.ceil((deadline - before) / 1000))
		})).toBe(true)
	}
	let keys = []
	try {
		const headers = { 'content-type': 'application/json' }
		const valid = JSON.stringify(data)
		expect((await request.post(endpoint, { data: valid.padEnd(16_384), headers })).status()).toBe(202)
		expect((await request.post(endpoint, { data: valid.padEnd(16_385), headers })).status()).toBe(413)
		data.metrics.lcp.value = 1002
		expect((await request.post(endpoint, { data })).status()).toBe(202)
		const now = await redisTime()
		const minutes = [0, 1].map(delta => 'field-performance:v2:budget:minute:' + (Math.floor(now / 60_000) + delta))
		const days = [0, 1].map(delta => 'field-performance:v2:budget:day:' + new Date(now + delta * 86_400_000).toISOString().slice(0, 10))
		keys = [...minutes, ...days]
		for (const key of minutes) await client.set(key, '120', 'EX', 120)
		await expectRefusal(60_000)
		for (const key of days) await client.set(key, '20000', 'EX', 120)
		await expectRefusal(86_400_000)
		for (const key of days) await client.set(key, 'unavailable', 'EX', 120)
		expect((await request.post(endpoint, { data })).status()).toBe(503)
		const exported = await request.get(endpoint, { headers: { 'x-scrape-token': process.env.METRICS_SCRAPE_TOKEN } })
		expect(exported.status()).toBe(200)
		const row = (await exported.json()).segments.find(row => row.device === 'tablet' && row.connection === '3g')
		expect(row.navigationCount).toBe(2)
		expect(row.metrics.lcp.distribution).toEqual([{ value: 1250, count: 2 }])
	} finally {
		if (keys.length) await client.del(...keys)
		await client.quit()
	}
})
