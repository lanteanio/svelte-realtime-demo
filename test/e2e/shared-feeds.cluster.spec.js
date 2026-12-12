import { expect, test } from '@playwright/test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay'
import { confirmAndClick, waitForWS } from './helpers.js'
import { alternate, openStream, withReplicas } from './stream-session.js'
import { expectHydrated, restoreTopkDefaults, setBias, setSpeed, total } from './topk-helpers.js'
import { frameEvents } from './wire-frames.js'

// Keep cursor metadata only. The loader can also fill a gap, but in
// that case a complete-looking list does not demonstrate replay.
function observeReplay(context) {
	const trace = []
	context.on('page', page => page.on('websocket', socket => {
		const requests = new Set()
		socket.on('framesent', ({ payload }) => {
			if (typeof payload !== 'string') return
			let frame
			try { frame = JSON.parse(payload) } catch { return }
			for (const request of Array.isArray(frame?.batch) ? frame.batch : [frame]) {
				if (request?.rpc !== 'demos/from-seq/eventStream' || !request.stream) continue
				requests.add(request.id)
				trace.push({ request: request.seq ?? null, epoch: request.epoch ?? null })
			}
		})
		socket.on('framereceived', ({ payload }) => {
			if (!requests.size || typeof payload !== 'string') return
			let frame
			try { frame = JSON.parse(payload) } catch { return }
			for (const event of frameEvents(frame)) {
				if (event?.topic !== '__rpc') continue
				const answers = event.event === '__batch' ? event.data?.batch : [{ ...event.data, id: event.event }]
				for (const answer of answers ?? []) {
					if (answer?.attach || !requests.delete(answer?.id)) continue
					trace.push({ reply: answer.seq ?? null, epoch: answer.epoch ?? null,
						replay: answer.replay === true, rows: Array.isArray(answer.data) ? answer.data.length : null })
				}
			}
		})
	}))
	return trace
}

// Check the reset on the wire as well as in the ledger. A following tick
// can share a paint with the reset, but must never substitute for delivery.
function observeResets({ context, tenant }) {
	const resets = []
	context.on('page', page => page.on('websocket', socket => {
		socket.on('framereceived', ({ payload }) => {
			if (typeof payload !== 'string' || !payload.includes('demos:counter:tick')) return
			for (const { topic, event, data } of frameEvents(JSON.parse(payload))) {
				if (topic === '@t/' + tenant + '/demos:counter:tick' && event === 'set' && data?.value === 0) {
					resets.push(data.generation)
				}
			}
		})
	}))
	return resets
}

async function openPeer({ scoped, publicVisitor }) {
	const replay = observeReplay(scoped.context)
	const resets = observeResets(scoped)
	const [top, counter, feed] = await Promise.all([
		openStream(await publicVisitor(), 'topk', 'topk:control:speed', ['topk/setSpeed', 'topk/setBias']),
		openStream(scoped, 'counter-resume', 'counter:tick', ['counter-resume/reset']),
		openStream(scoped, 'from-seq', 'fromseq:events')
	])
	await expect(counter.page.getByTestId('counter')).toHaveAttribute('data-hydrated', 'true')
	await expectHydrated(top.page)
	await expect(feed.page.getByTestId('event-row').first()).toBeVisible()
	return { top: top.page, counter: counter.page, feed: feed.page, replay, resets, streams: { top, counter, feed } }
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
	await expect.poll(() => reader.resets.length).toBe(index + 1)
	await expect.poll(() => writer.resets.length).toBe(index + 1)
	expect(reader.resets).toEqual(writer.resets)
	expect(new Set(reader.resets).size).toBe(index + 1)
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
	await expect(replayed).toBeVisible()
	await expect(replayed, `gap after #${frozen[0]} through #${target}, cursors ${JSON.stringify(writer.replay)}`).toHaveAttribute('data-replayed', 'true')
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
			console.log('REPLAY_CURSORS ' + JSON.stringify(peers.map(peer => peer.replay)))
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

test('a replaced replay buffer reloads the gap once and resumes replay in its new epoch', async ({ browser, baseURL }) => {
	await withReplicas(browser, baseURL, async ([a, b]) => {
		const url = process.env.REDIS_URL
		if (!url || new URL(url).hostname !== '127.0.0.1' || !process.env.TEST_REDIS_CONTAINER?.startsWith('srd-test-redis-')) {
			throw new Error('requires the disposable local Redis fixture')
		}
		const trace = observeReplay(a.scoped.context)
		const topic = 'fromseq:events'
		const { page } = await openStream(a.scoped, 'from-seq', topic)
		const { page: peer } = await openStream(b.scoped, 'from-seq', topic)
		await expect(page.getByTestId('event-row').first()).toBeVisible()
		const client = createRedisClient({ url, autoShutdown: false })
		const buffer = createReplay(client, { size: 200, ttl: 3600 })
		try {
			for (const replace of [true, false]) {
				await page.getByTestId('toggle-subscribe').click()
				await expect(page.getByTestId('status')).toContainText('paused')
				const frozen = (await sequence(page))[0]
				if (replace) await buffer.clearTopic('@t/acme/demos:' + topic)
				await expect.poll(async () => (await sequence(peer))[0], { timeout: 8000 }).toBeGreaterThan(frozen + 2)
				expect((await sequence(page))[0]).toBe(frozen)
				await page.getByTestId('toggle-subscribe').click()
				await expect(page.getByTestId('event-tier-evt-' + (frozen + 1))).toHaveText(replace ? 'rehydrate' : 'replay')
				const [request, reply] = trace.slice(-2)
				expect(request.request).toBeGreaterThan(0)
				expect(reply.replay).toBe(!replace)
				expect(reply.epoch === request.epoch).toBe(!replace)
				const rows = await sequence(page)
				expect(rows).toEqual(rows.map((_, i) => rows[0] - i))
			}
		} finally {
			console.log('REPLAY_REPLACEMENT ' + JSON.stringify(trace))
			buffer.destroy()
			await client.quit()
		}
	})
})
