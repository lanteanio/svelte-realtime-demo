import { expect, test } from '@playwright/test'
import { confirmAndClick, waitForWS } from './helpers.js'
import { alternate, openStream, withReplicas } from './stream-session.js'
import { expectHydrated, restoreTopkDefaults, setBias, setSpeed, total } from './topk-helpers.js'

async function openPeer({ scoped, publicVisitor }) {
	const [top, counter, feed] = await Promise.all([
		openStream(await publicVisitor(), 'topk', 'topk:control:speed', ['topk/setSpeed', 'topk/setBias']),
		openStream(scoped, 'counter-resume', 'counter:tick', ['counter-resume/reset']),
		openStream(scoped, 'from-seq', 'fromseq:events')
	])
	await expect(counter.page.getByTestId('counter')).toHaveAttribute('data-hydrated', 'true')
	await expectHydrated(top.page)
	await expect(feed.page.getByTestId('event-row').first()).toBeVisible()
	return { top: top.page, counter: counter.page, feed: feed.page, streams: { top, counter, feed } }
}

async function sequence(page) {
	return page.getByTestId('event-row').evaluateAll(nodes => nodes.map(node => Number(node.textContent.match(/#(\d+)/)?.[1])))
}

async function count(page) {
	const value = (await page.getByTestId('counter').innerText()).trim()
	expect(value).toMatch(/^\d+$/)
	return Number(value)
}

async function cycle(writer, reader, index) {
	const speed = index % 2 === 0 ? 9 : 15
	const bias = index % 2 === 0 ? 'hot' : 'monopoly'
	const before = await Promise.all([writer, reader].map(peer => total(peer.top, 'lb-lifetime')))
	await setSpeed(writer.top, speed)
	await setBias(writer.top, bias)
	for (const { top } of [writer, reader]) {
		await expect(top.getByText('Firehose (' + speed + ' events/sec)')).toBeVisible()
		await expect(top.getByTestId('bias-' + bias)).toHaveClass(/btn-primary/)
	}
	await Promise.all([writer, reader].map(peer => expect.poll(() => count(peer.counter), { timeout: 8000 }).toBeGreaterThanOrEqual(4)))
	const zeros = reader.counter.locator('[data-testid="ledger-row"][data-value="0"]')
	const previous = await zeros.count()
	await confirmAndClick(writer.counter.getByTestId('reset-button'))
	await expect(zeros).toHaveCount(previous + 1)
	await expect.poll(() => count(writer.counter)).toBeLessThan(3)

	await writer.feed.getByTestId('toggle-subscribe').click()
	await expect(writer.feed.getByTestId('status')).toContainText('paused')
	const frozen = await sequence(writer.feed)
	await expect.poll(async () => (await sequence(reader.feed))[0], { timeout: 8000 }).toBeGreaterThan(frozen[0] + 1)
	expect(await sequence(writer.feed)).toEqual(frozen)
	const target = (await sequence(reader.feed))[0]
	await writer.feed.getByTestId('toggle-subscribe').click()
	await expect(writer.feed.getByTestId('status')).toContainText('subscribed')
	const replayed = writer.feed.getByTestId('event-row').filter({
		has: writer.feed.getByText('#' + (frozen[0] + 1), { exact: true })
	})
	await expect(replayed).toHaveAttribute('data-replayed', 'true')
	await Promise.all([writer, reader].map(async (peer, i) => {
		await expect.poll(async () => (await sequence(peer.feed))[0]).toBeGreaterThanOrEqual(target)
		const rows = await sequence(peer.feed)
		expect(rows).toContain(frozen[0])
		expect(rows).toEqual(rows.map((_, offset) => rows[0] - offset))
		await expect.poll(() => count(peer.counter)).toBeGreaterThanOrEqual(2)
		await expect.poll(() => total(peer.top, 'lb-lifetime')).toBeGreaterThan(before[i])
	}))
}

// One reset, one replay and two Top K control changes per visitor per pair.
// Periodic traffic scales with time. Each of four replicas can publish
// all four leaderboards, with extra messages when windows roll over.
function checkTraffic(sample, pairs, seconds) {
	for (const [name, { sent, received }] of Object.entries(sample)) {
		const top = name === 'top'
		expect(sent.frames, name + ' outbound activity').toBeGreaterThanOrEqual(pairs)
		expect(received.frames, name + ' inbound activity').toBeGreaterThanOrEqual(pairs * 4)
		expect(sent.frames / pairs, name + ' frames sent').toBeLessThanOrEqual(top ? 8 : 4)
		expect(sent.bytes / pairs, name + ' bytes sent').toBeLessThanOrEqual(top ? 1024 : 512)
		expect(received.frames / seconds, name + ' frames received per second').toBeLessThanOrEqual(top ? 28 : 2)
		expect(received.bytes / seconds, name + ' bytes received per second').toBeLessThanOrEqual(top ? 12288 : 512)
	}
}

test('public leaderboards, cross-tenant counter resets and gap replay keep advancing for two minutes', async ({ browser, baseURL }) => {
	test.setTimeout(300_000)
	await withReplicas(browser, baseURL, async replicas => {
		const peers = await Promise.all(replicas.map(openPeer))
		try {
			const { samples, pairs, seconds } = await alternate('feed', peers, 16, 8100, cycle)
			for (const sample of samples) checkTraffic(sample, pairs, seconds)
		} finally {
			const restored = await restoreTopkDefaults(browser, {
				baseURL,
				async open(page, options) {
					await page.goto('/demos/topk', options)
					await waitForWS(page)
				}
			})
			expect.soft(restored, 'restore Top K defaults').toBe(true)
		}
	})
})
