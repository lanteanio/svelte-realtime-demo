import { test, expect } from '@playwright/test'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createAggregateGenerationStore } from 'svelte-adapter-uws-extensions/redis/aggregate-generations'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { TOPICS } from '../../src/lib/server/topics.js'
import {
	auditTraces,
	displayedIdentity,
	expectSessionEnded,
	forget,
	leaveTraces,
	openForget
} from './forget-helpers.js'
import { waitForWS } from './helpers.js'

const INSTANCE_A = assertSafeE2ETarget(process.env.BASE_URL || 'http://localhost:3091').href.replace(/\/$/, '')
const INSTANCE_B = assertSafeE2ETarget(process.env.INSTANCE_B || 'http://localhost:3092').href.replace(/\/$/, '')

test.skip(!process.env.INSTANCE_B, 'forget cluster coverage requires two explicit replica targets')
test.describe.configure({ mode: 'serial' })

async function sameIdentityOnTwoReplicas(browser) {
	const context = await browser.newContext({ baseURL: INSTANCE_A })
	const a = await context.newPage()
	await openForget(a, `${INSTANCE_A}/demos/forget`)
	const b = await context.newPage()
	await openForget(b, `${INSTANCE_B}/demos/forget`)
	expect(await displayedIdentity(b)).toBe(await displayedIdentity(a))
	return { context, a, b }
}

test.describe('cluster: /demos/forget', () => {
	test('erasures on alternating replicas each advance both privacy windows by one shared generation', async ({ browser }) => {
		test.skip(process.env.LOCAL_E2E !== '1', 'reads the local harness Redis')
		const url = process.env.REDIS_URL
		if (!url || new URL(url).hostname !== '127.0.0.1') throw new Error('expected the local harness Redis')
		const client = createRedisClient({ url, autoShutdown: false })
		const store = createAggregateGenerationStore(client, { namespace: 'svelte-realtime-demo' })
		async function generation() {
			const [raw, protectedMark] = await Promise.all([
				store.readGeneration(TOPICS.demoPrivacyAggRaw),
				store.readGeneration(TOPICS.demoPrivacyAggPrivate)
			])
			expect(protectedMark).toEqual(raw)
			return BigInt(raw.sequence)
		}
		try {
			let previous = await generation()
			for (const side of ['a', 'b', 'a']) {
				const pair = await sameIdentityOnTwoReplicas(browser)
				try {
					await forget(pair[side], 0)
					await expectSessionEnded(pair[side === 'a' ? 'b' : 'a'], 'Your session ended in another tab. Check that tab for the erasure result.')
					const current = await generation()
					expect(current).toBe(previous + 1n)
					previous = current
				} finally {
					await pair.context.close()
				}
			}
		} finally {
			store.destroy()
			await client.quit()
		}
	})

	test('app traces converge across replicas; erasure on B ends the session on A as well', async ({ browser }) => {
		const pair = await sameIdentityOnTwoReplicas(browser)
		try {
			const identity = await displayedIdentity(pair.a)
			const fromA = await leaveTraces(pair.a)
			expect(fromA.total).toBe(3)
			await auditTraces(pair.b, 3)
			const fromB = await leaveTraces(pair.b)
			expect(fromB.total).toBe(6)
			await auditTraces(pair.a, 6)

			const result = await forget(pair.b, 6)
			expect(result.counts.appDemoLog).toBe(6)
			expect(result.counts.push + result.counts.presence + result.counts.durable).toBeGreaterThan(0)
			// A's socket lives on the other replica; the revocation reaches it there.
			await expectSessionEnded(pair.a, 'Your session ended in another tab. Check that tab for the erasure result.')

			await pair.a.getByTestId('fg-reload').click()
			await waitForWS(pair.a)
			expect(await displayedIdentity(pair.a)).not.toBe(identity)
			await auditTraces(pair.a, 0)
		} finally {
			await pair.context.close()
		}
	})

	test('the idempotent draft is shared before erasure and erased with it', async ({ browser }) => {
		test.skip(process.env.LOCAL_E2E !== '1', 'reads the local harness Redis')
		const redis = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false }).redis
		const pair = await sameIdentityOnTwoReplicas(browser)
		try {
			// The draft's cache keys carry the user id; read it from the session.
			const sid = (await pair.context.cookies()).find((cookie) => cookie.name === 'identity')?.value
			const userId = await redis.hget(`identity-session:${sid}`, 'id')
			expect(userId).toMatch(/^[0-9a-f-]{36}$/)
			const draftKeys = async () => (await redis.keys('demos:forget:idemp:*')).filter((key) => key.includes(userId))

			const first = await leaveTraces(pair.a)
			await new Promise((resolve) => setTimeout(resolve, 1_100))
			const cached = await leaveTraces(pair.b)
			expect(cached.draft).toBe(first.draft)
			expect(cached.total).toBe(6)
			expect((await draftKeys()).length).toBeGreaterThan(0)

			await forget(pair.b, 6)
			await expectSessionEnded(pair.a, 'Your session ended in another tab. Check that tab for the erasure result.')
			expect(await draftKeys()).toEqual([])
		} finally {
			await pair.context.close()
			await redis.quit()
		}
	})
})
