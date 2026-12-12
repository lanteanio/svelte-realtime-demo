import { expect, test } from '@playwright/test'
import { alternate, openStream, withReplicas } from './stream-session.js'

async function openPeer({ scoped, publicVisitor }) {
	const [news, checkout] = await Promise.all([
		openStream(await publicVisitor(), 'news', 'news:stories', ['news/setSpeed', 'news/signPublish']),
		openStream(scoped, 'checkout', 'checkout:count', ['checkout/placeOrder'], 5)
	])
	await expect(checkout.page.getByTestId('checkout-count')).toHaveAttribute('data-hydrated', 'true')
	await expect(news.page.getByTestId('news-story').first()).toBeVisible()
	await expect(news.page.getByTestId('news-speed-label')).toHaveText(/view events\/sec|paused/)
	return { news: news.page, checkout: checkout.page, streams: { news, checkout } }
}

async function order(writer, reader, count) {
	await writer.checkout.getByTestId('checkout-retry').click()
	await expect(writer.checkout.getByTestId('checkout-retry')).toBeEnabled()
	for (const peer of [writer, reader]) {
		await expect(peer.checkout.getByTestId('checkout-count')).toHaveText(String(count))
	}
	await expect(writer.checkout.getByTestId('checkout-history-count')
		.filter({ hasText: new RegExp('^count = ' + count + '$') })).toHaveCount(5)
}

async function publish(writer, reader, speed, headline) {
	const views = page => page.getByTestId('stat-totalViews').innerText().then(Number)
	const before = await views(reader.news)
	await writer.news.getByTestId('news-speed-input').fill(String(speed))
	await expect(reader.news.getByTestId('news-speed-label')).toHaveText(speed + ' view events/sec')
	await writer.news.getByTestId('news-headline-input').fill(headline)
	await writer.news.getByTestId('news-publish-button').click()
	for (const { news } of [writer, reader]) {
		await expect(news.getByTestId('news-story-headline').filter({ hasText: headline })).toHaveCount(1)
		await expect(news.getByTestId('stat-newestHeadline')).toHaveText(headline)
		await expect.poll(() => views(news)).toBeGreaterThan(before)
	}
}

test('checkout retries and newsroom posts reach the other replica for two minutes', async ({ browser, baseURL }) => {
	test.setTimeout(240_000)
	await withReplicas(browser, baseURL, async replicas => {
		const peers = await Promise.all(replicas.map(openPeer))
		const first = Number(await peers[0].checkout.getByTestId('checkout-count').innerText())
		await expect(peers[1].checkout.getByTestId('checkout-count')).toHaveText(String(first))
		const prefix = 'Evening edition ' + Date.now()
		const rankings = peer => peer.news.getByTestId('lb-news-lifetime-row').allTextContents()
		let previous = await Promise.all(peers.map(rankings))
		try {
			// Leave room for other stories within the publisher's minute quota.
			const { samples, pairs, seconds } = await alternate('order', peers, 14, 9400, async (writer, reader, i) => {
				await Promise.all([
					order(writer, reader, first + i + 1),
					publish(writer, reader, i % 2 ? 12 : 8, prefix + ' issue ' + i + '.')
				])
				// Eviction can lower the counts. Check for fresh rankings
				// separately from the independently maintained Redis total.
				if (i % 3 === 1) {
					await Promise.all(peers.map(async (peer, index) => {
						await expect.poll(() => rankings(peer)).not.toEqual(previous[index])
						await expect(peer.news.getByTestId('lb-news-lifetime-count').first()).toHaveText(/^\d+$/)
					}))
					previous = await Promise.all(peers.map(rankings))
				}
			})
			for (const { checkout, news } of samples) {
				expect(checkout.sent.frames / pairs).toBeLessThanOrEqual(7)
				expect(checkout.sent.bytes / pairs).toBeLessThanOrEqual(1536)
				expect(checkout.received.frames / pairs).toBeLessThanOrEqual(10)
				expect(checkout.received.bytes / pairs).toBeLessThanOrEqual(2048)
				expect(news.sent.frames / pairs).toBeLessThanOrEqual(8)
				expect(news.sent.bytes / pairs).toBeLessThanOrEqual(1024)
				expect(news.received.frames / seconds).toBeLessThanOrEqual(32)
				expect(news.received.bytes / seconds).toBeLessThanOrEqual(32768)
			}
		} finally {
			await peers[0].news.getByTestId('news-speed-input').fill('5', { timeout: 5000 })
			await expect(peers[1].news.getByTestId('news-speed-label')).toHaveText('5 view events/sec')
		}
	})
})
