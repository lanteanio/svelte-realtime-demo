import { test, expect } from '@playwright/test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { captureAttachedTopics, setSessionTenant } from './tenants-helpers.js'
import {
	attach,
	detach,
	feedRows,
	openPhases,
	publishPair,
	waitForPair
} from './phases-helpers.js'

const INSTANCE_A = assertSafeE2ETarget(process.env.BASE_URL || 'http://localhost:3091').href.replace(/\/$/, '')
const INSTANCE_B = assertSafeE2ETarget(process.env.INSTANCE_B || 'http://localhost:3092').href.replace(/\/$/, '')

test.skip(!process.env.INSTANCE_B, 'phases cluster coverage requires two explicit replica targets')

function captureCreatedFrames(page) {
	const frames = []
	page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
		if (typeof payload !== 'string') return
		let frame
		try { frame = JSON.parse(payload) } catch { return }
		const events = frame?.type === 'batch' && Array.isArray(frame.events) ? frame.events : [frame]
		const ids = events.filter(event => event?.event === 'created' && event.topic?.endsWith('demos:phases:feed'))
			.map(event => event.data.id.slice(0, 8))
		if (ids.length > 0) frames.push(ids)
	}))
	return frames
}

async function openPair(browser) {
	const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
	const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
	const publicContext = await browser.newContext({ baseURL: INSTANCE_B })
	try {
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const publicPage = await publicContext.newPage()
		await Promise.all([setSessionTenant(a, 'acme'), setSessionTenant(b, 'globex')])
		const topics = [a, b, publicPage].map(captureAttachedTopics)
		const createdFrames = [a, b, publicPage].map(captureCreatedFrames)
		await Promise.all([
			openPhases(a, `${INSTANCE_A}/demos/phases`),
			openPhases(b, `${INSTANCE_B}/demos/phases`),
			openPhases(publicPage, `${INSTANCE_B}/demos/phases`)
		])
		expect(topics[0]).toContain('@t/acme/demos:phases:feed')
		expect(topics[1]).toContain('@t/globex/demos:phases:feed')
		expect(topics[2]).toContain('demos:phases:feed')
		return { ctxA, ctxB, publicContext, a, b, publicPage, createdFrames }
	} catch (error) {
		await Promise.allSettled([ctxA.close(), ctxB.close(), publicContext.close()])
		throw error
	}
}

test.describe('cluster: /demos/phases', () => {
	test('a pair published on replica A arrives in order in all three gallery scopes', async ({ browser }) => {
		const pair = await openPair(browser)
		try {
			const ids = await publishPair(pair.a)
			const [rowsA, rowsB, rowsPublic] = await Promise.all([pair.a, pair.b, pair.publicPage].map(page => waitForPair(page, ids)))
			expect(rowsA).toEqual(rowsB)
			expect(rowsPublic).toEqual(rowsA)
			expect(rowsA.map((row) => row?.half)).toEqual(['first', 'second'])
			for (const frames of pair.createdFrames) expect(frames).toEqual([ids])
		} finally {
			await Promise.allSettled([pair.ctxA.close(), pair.ctxB.close(), pair.publicContext.close()])
		}
	})

	test('a detached replica catches up from shared storage when it explicitly reattaches', async ({ browser }) => {
		const pair = await openPair(browser)
		try {
			await detach(pair.b)
			const ids = await publishPair(pair.a)
			await waitForPair(pair.a, ids)
			await expect(pair.b.getByTestId('ph-feed')).toHaveCount(0)
			await attach(pair.b)
			await waitForPair(pair.b, ids)
		} finally {
			await Promise.allSettled([pair.ctxA.close(), pair.ctxB.close(), pair.publicContext.close()])
		}
	})

	test('a failed batch on replica B leaves all three gallery scopes unchanged', async ({ browser }) => {
		const pair = await openPair(browser)
		try {
			const [beforeA, beforeB, beforePublic] = await Promise.all([pair.a, pair.b, pair.publicPage].map(feedRows))
			expect(beforeA).toEqual(beforeB)
			await pair.b.getByTestId('ph-publish-fail').click()
			await expect(pair.b.getByTestId('ph-batch-error')).toContainText('VALIDATION')
			await pair.a.waitForTimeout(1_500)
			expect(await feedRows(pair.a)).toEqual(beforeA)
			expect(await feedRows(pair.b)).toEqual(beforeB)
			expect(await feedRows(pair.publicPage)).toEqual(beforePublic)
			expect(pair.createdFrames).toEqual([[], [], []])
		} finally {
			await Promise.allSettled([pair.ctxA.close(), pair.ctxB.close(), pair.publicContext.close()])
		}
	})

	test('a rejected Redis append publishes nothing and the next valid pair still arrives', async ({ browser }) => {
		test.skip(process.env.LOCAL_E2E !== '1', 'uses the disposable local Redis harness')
		const url = new URL(process.env.REDIS_URL)
		expect(['127.0.0.1', 'localhost', '[::1]']).toContain(url.hostname)
		const { redis } = createRedisClient({ url: url.href, autoShutdown: false })
		const pair = await openPair(browser)
		const key = 'demos:phases:feed'
		const backup = key + ':' + crypto.randomUUID()
		let saved = false
		let written = false
		try {
			if (await redis.exists(key)) {
				await redis.rename(key, backup)
				saved = true
			}
			await redis.set(key, 'unavailable fixture')
			written = true
			await pair.b.getByTestId('ph-publish-pair').click()
			await expect(pair.b.getByTestId('ph-batch-error')).toContainText('UNAVAILABLE')
			expect(await redis.get(key)).toBe('unavailable fixture')
			await redis.del(key)
			written = false
			if (saved) {
				await redis.rename(backup, key)
				saved = false
			}
			const ids = await publishPair(pair.a)
			await Promise.all([pair.a, pair.b, pair.publicPage].map(page => waitForPair(page, ids)))
			for (const frames of pair.createdFrames) expect(frames).toEqual([ids])
		} finally {
			await Promise.allSettled([pair.ctxA.close(), pair.ctxB.close(), pair.publicContext.close()])
			try {
				if (written) await redis.del(key)
				if (saved) await redis.rename(backup, key)
			} finally { await redis.quit() }
		}
	})
})
