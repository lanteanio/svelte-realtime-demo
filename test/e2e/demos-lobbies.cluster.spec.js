import { test, expect } from '@playwright/test'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import {
	expectMembership,
	expectNoLobbyErrors,
	expectTableGone,
	freshTableId,
	joinById,
	joinFromRow,
	message,
	openLobbies,
	roomRow,
	sendMessage
} from './lobbies-helpers.js'

const INSTANCE_A = assertSafeE2ETarget(process.env.BASE_URL || 'http://localhost:3091').href.replace(/\/$/, '')
const INSTANCE_B = assertSafeE2ETarget(process.env.INSTANCE_B || 'http://localhost:3092').href.replace(/\/$/, '')

test.skip(!process.env.INSTANCE_B, 'lobbies cluster coverage requires two explicit replica targets')

async function countsNow(page, id) {
	const [table, roster] = await Promise.all([
		roomRow(page, id).getByTestId('lob-room-count').textContent(),
		page.getByTestId('lob-presence').locator('li').count()
	])
	return { table: table?.trim(), roster }
}

test.describe('cluster: /demos/lobbies', () => {
	test('one durable identity alternating replicas never inflates beyond 1/8', async ({ browser }) => {
		const ctx = await browser.newContext()
		const id = freshTableId()
		for (const origin of [INSTANCE_A, INSTANCE_B, INSTANCE_A, INSTANCE_B]) {
			const page = await ctx.newPage()
			try {
				await openLobbies(page, `${origin}/demos/lobbies`)
				await joinById(page, id)
				await expectMembership(page, id, 1)
				await page.getByTestId('lob-leave').click()
				await expectTableGone(page, id)
			} finally {
				await page.close()
			}
		}
		await ctx.close()
	})

	test('membership, messages, owner succession, and close converge across replicas', async ({ browser }) => {
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const id = freshTableId()
		try {
			await Promise.all([
				openLobbies(a, `${INSTANCE_A}/demos/lobbies`),
				openLobbies(b, `${INSTANCE_B}/demos/lobbies`)
			])
			await joinById(a, id)
			await joinFromRow(b, id)
			await Promise.all([expectMembership(a, id, 2), expectMembership(b, id, 2)])
			const fromA = `cluster-a-${Date.now()}`
			const fromB = `cluster-b-${Date.now()}`
			await sendMessage(a, fromA)
			await Promise.all([expect(message(a, fromA)).toHaveCount(1), expect(message(b, fromA)).toHaveCount(1)])
			await sendMessage(b, fromB, 'enter')
			await Promise.all([expect(message(a, fromB)).toHaveCount(1), expect(message(b, fromB)).toHaveCount(1)])

			await expect(a.getByTestId('lob-close')).toBeEnabled()
			await expect(b.getByTestId('lob-close')).toBeDisabled()
			await a.getByTestId('lob-leave').click()
			await expectMembership(b, id, 1)
			await expect(b.getByTestId('lob-owner-badge')).toHaveText('you own this table', { timeout: 15_000 })
			await b.getByTestId('lob-close').click()
			await expect(message(b, fromA)).toHaveCount(0, { timeout: 10_000 })
			await expect(message(b, fromB)).toHaveCount(0, { timeout: 10_000 })
			await expectNoLobbyErrors(a, b)
		} finally {
			await b.getByTestId('lob-leave').click({ timeout: 2_000 }).catch(() => {})
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})

	test('two members reloading twice keep the table count equal to the roster', async ({ browser }) => {
		test.setTimeout(150_000)
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		const id = freshTableId()
		const home = { a: INSTANCE_A, b: INSTANCE_B }
		const away = { a: INSTANCE_B, b: INSTANCE_A }
		try {
			await openLobbies(a, `${home.a}/demos/lobbies`)
			await openLobbies(b, `${home.b}/demos/lobbies`)
			await joinById(a, id)
			await joinFromRow(b, id)
			await Promise.all([expectMembership(a, id, 2), expectMembership(b, id, 2)])

			// A reload drops the socket and leaves the page back in the lobby, so
			// the visitor rejoins from the table row. The first reload lands on
			// the same replica; the second lands on the other one, as a load
			// balancer may route it.
			for (const target of [home, away]) {
				for (const [key, page, other] of [['a', a, b], ['b', b, a]]) {
					await openLobbies(page, `${target[key]}/demos/lobbies`)
					await joinFromRow(page, id)
					await Promise.all([expectMembership(page, id, 2), expectMembership(other, id, 2)])
					// The old membership has a short presence grace after its socket
					// closes. Past it, read both counts once rather than poll, so a
					// leftover occupant that lingers a little longer still fails.
					await page.waitForTimeout(6_000)
					for (const viewer of [page, other]) {
						expect(await countsNow(viewer, id)).toEqual({ table: '2/8', roster: 2 })
					}
				}
			}

			await a.getByTestId('lob-leave').click()
			await expectMembership(b, id, 1)
			await b.getByTestId('lob-leave').click()
			await Promise.all([expectTableGone(a, id), expectTableGone(b, id)])
			await expectNoLobbyErrors(a, b)
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})
})
