import { test, expect } from '@playwright/test'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { sharedIdentityState, watchWire } from './helpers.js'
import { setSessionTenant } from './tenants-helpers.js'
import { deliveriesSince, formatDeliverySince, markDelivery, newestSince } from './wire-report.js'
import {
	inStableRound,
	openPrivacy,
	pinRoundId,
	protectedSnapshot,
	rawState,
	RETRIED_SEQUENCE_TIMEOUT,
	roundState,
	STAGED_ROUND_STEP,
	submitMood,
	unpinRoundId,
	waitForDistinct,
	waitForProtected,
	windowRawCount
} from './privacy-helpers.js'

const INSTANCE_A = assertSafeE2ETarget(process.env.BASE_URL || 'http://localhost:3091').href.replace(/\/$/, '')
const INSTANCE_B = assertSafeE2ETarget(process.env.INSTANCE_B || 'http://localhost:3092').href.replace(/\/$/, '')

test.skip(!process.env.INSTANCE_B, 'privacy cluster coverage requires two explicit replica targets')

test.describe('cluster: /demos/privacy', () => {
	test('a read-only replica shows a protected release produced on another replica', async ({ browser }) => {
		test.setTimeout(150_000)
		const observerContext = await browser.newContext({ baseURL: INSTANCE_A })
		const writerContext = await browser.newContext({ baseURL: INSTANCE_B })
		try {
			const observer = await observerContext.newPage()
			const writer = await writerContext.newPage()
			const wire = watchWire(observer)
			await Promise.all([openPrivacy(observer), openPrivacy(writer)])
			await inStableRound(writer, async () => {
				const mark = markDelivery(wire, 'privateMood')
				await submitMood(writer, 4)
				await writer.getByTestId('pv-invite').click()
				await expect.poll(() => Boolean(newestSince(wire, mark)), { timeout: 10_000 }).toBe(true)
				await waitForProtected(observer)
				// A later subscriber gets the protected snapshot without a local write.
				await observer.reload()
				await waitForProtected(observer)
			})
		} finally {
			await Promise.allSettled([observerContext.close(), writerContext.close()])
		}
	})

	test('one cloned identity counts once across replicas, then two fresh identities cross k consistently', async ({ browser }) => {
		// Sized for the retry: a crossing costs about two rounds before the
		// second attempt starts. The below-k assertions after it are the point
		// of the test and must not be skipped to save the time.
		test.setTimeout(RETRIED_SEQUENCE_TIMEOUT)
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const a = await ctxA.newPage()
		await openPrivacy(a, `${INSTANCE_A}/demos/privacy`)
		const state = await sharedIdentityState(ctxA, INSTANCE_B)
		const ctxSameB = await browser.newContext({ baseURL: INSTANCE_B, storageState: state })
		const sameB = await ctxSameB.newPage()
		const ctxFreshA = await browser.newContext({ baseURL: INSTANCE_A })
		const freshA = await ctxFreshA.newPage()
		const ctxFreshB = await browser.newContext({ baseURL: INSTANCE_B })
		const freshB = await ctxFreshB.newPage()
		const contexts = [ctxA, ctxSameB, ctxFreshA, ctxFreshB]
		const pages = [a, sameB, freshA, freshB]
		const observers = ['original identity on A', 'cloned identity on B', 'fresh identity on A', 'fresh identity on B']
		try {
			await Promise.all([
				openPrivacy(sameB, `${INSTANCE_B}/demos/privacy`),
				openPrivacy(freshA, `${INSTANCE_A}/demos/privacy`),
				openPrivacy(freshB, `${INSTANCE_B}/demos/privacy`)
			])
			// Start from a round this test controls. Inheriting a round already
			// at or above k made every below-k assertion below conditional, so
			// the claim the test is named for - one identity on two replicas
			// counts once, and the protected value stays WITHHELD - could go
			// entirely unexercised while the test reported green.
			// Retried as a whole rather than asserted across a boundary. Every
			// count below is scoped to one round, and this is the longest
			// round-scoped sequence in the suite - seven submissions across two
			// replicas, each waiting on a cross-replica publish - so it is the one
			// most likely to outlive the wall-clock minute it runs in. Widening the
			// headroom only moves the odds; the boundary has to be handled, and a
			// reconfirmation later in the sequence cannot help a submission that
			// threw on the boundary before reaching it.
			//
			// The page setup stays OUTSIDE the retry deliberately: a second attempt
			// re-submits from the SAME identities, and inStableRound starts it in a
			// round later than any the first attempt reached, so none of them is
			// counted there yet. Recreating the contexts would bring new identities
			// into the sequence's counts.
			await inStableRound(a, async (initialRound) => {
				expect(initialRound.distinct).toBeLessThan(initialRound.k - 1)
				const initialRaw = await windowRawCount(a)
				const held = await protectedSnapshot(a)
				const rawMarks = pages.map(page => {
					const wire = watchWire(page)
					return { wire, mark: markDelivery(wire, 'rawMood') }
				})
				const latestRaw = () => rawMarks.map(({ wire, mark }) => newestSince(wire, mark)?.data)
				try {
					await submitMood(a, 1)
					const first = latestRaw()[0]
					expect(first.n).toBe(initialRaw.n + 1)
					if (initialRaw.n === 0) expect(first.sum).toBe(1)
					await expect.poll(latestRaw).toEqual(pages.map(() => first))

					const secondMarks = rawMarks.map(({ wire }) => markDelivery(wire, 'rawMood'))
					await submitMood(sameB, 5)
					const total = { n: first.n + 1, sum: first.sum + 5 }
					await expect.poll(() => latestRaw().map(value => ({ n: value?.n, sum: value?.sum })))
						.toEqual(pages.map(() => total))
					await waitForDistinct(a, initialRound.distinct + 1)
					await a.waitForTimeout(750)
					for (const [index, { wire }] of rawMarks.entries()) {
						let advanced = false
						for (const { data } of deliveriesSince(wire, secondMarks[index])) {
							if (!advanced && data.n === first.n && data.sum === first.sum) continue
							expect(data, observers[index]).toMatchObject(total)
							advanced = true
						}
						expect(advanced, observers[index]).toBe(true)
						expect((await rawState(pages[index])).n, observers[index]).toBe(total.n)
					}
				} catch (error) {
					const detail = rawMarks.map(({ wire, mark }, i) => observers[i] + '\n' + formatDeliverySince(wire, mark))
					await test.info().attach('raw-aggregate-deliveries', { body: detail.join('\n\n'), contentType: 'text/plain' })
					throw error
				}
				const afterSameIdentity = await roundState(a)
				// One identity, two replicas, two submissions, exactly one contributor.
				expect(afterSameIdentity.distinct).toBe(initialRound.distinct + 1)
				expect(afterSameIdentity.distinct).toBeLessThan(afterSameIdentity.k)
				expect(await protectedSnapshot(a)).toBe(held)
				expect(await protectedSnapshot(sameB)).toBe(held)

				const protectedDeliveries = pages.map((page) => {
					const wire = watchWire(page)
					return { wire, mark: markDelivery(wire, 'privateMood') }
				})
				await submitMood(freshA, 2)
				await submitMood(freshB, 4)
				// Bring all three identities into the round together before k is
				// asserted, rather than resting on the two that submitted earlier in
				// the same window. Tolerating a rollover is no longer this block's job:
				// the sequence is retried as a whole above, so a boundary starts a new
				// attempt instead of being absorbed here.
				await submitMood(a, 3)
				await submitMood(freshA, 3)
				await submitMood(freshB, 3)
				await waitForDistinct(a, 3)
				const values = await Promise.all(pages.map((page) => waitForProtected(page)))
				const distinctValues = new Set(values).size
				if (distinctValues !== 1) {
					const report = protectedDeliveries.map(({ wire, mark }, index) =>
						`${observers[index]} displayed ${JSON.stringify(values[index])}\n${formatDeliverySince(wire, mark)}`)
					expect(distinctValues, `Protected values diverged in round ${initialRound.roundId}.\n\n${report.join('\n\n')}`).toBe(1)
				}
				for (const page of pages) expect((await roundState(page)).k).toBe(3)
			})
		} finally {
			await Promise.allSettled(contexts.map((context) => context.close()))
		}
	})

	// Placed last: it submits without asserting anything about the cohort, and
	// its submissions would otherwise change where the sequence test above
	// starts. A test that stages faults absorbs their cost.
	test('a boundary presenting through an ordinary step costs the attempt, not the test', async ({ browser }) => {
		// The failure shape this file actually produced on the tier was not a
		// detected crossing: it was a poll timing out on a count the tumble had
		// reset, thrown with no round awareness at all, which aborted the whole
		// sequence before any retry could run. Staged deterministically here:
		// the round id is pinned to a foreign value so the guard's re-read sees
		// a moved round, while the failing step is an ordinary poll timeout.
		// Asking for no room, the retry does not wait for a later round. Its
		// second window waits for the 30 s of headroom it asks for, which a
		// reading shows from about 2 to 32 s into a round: up to about 35 s.
		test.setTimeout(150_000)
		const ctx = await browser.newContext({ baseURL: INSTANCE_A })
		const page = await ctx.newPage()
		try {
			await openPrivacy(page, `${INSTANCE_A}/demos/privacy`)
			const attempts = []
			const outcome = await inStableRound(page, async (round, attempt) => {
				attempts.push(attempt)
				if (attempt === 1) {
					await pinRoundId(page, round.roundId + STAGED_ROUND_STEP)
					// An ordinary step, the waitForDistinct shape: a poll on a
					// count that will not reach its target, with nothing in it
					// that reads the round id or throws RoundRolled.
					await expect.poll(async () => (await rawState(page)).n, { timeout: 1500 })
						.toBe(Number.MAX_SAFE_INTEGER)
				}
				// The second window runs a REAL step the first attempt never
				// reached, so the retry provably hands back a working sequence
				// rather than only a fresh loop iteration. The staged round stays
				// pinned through it: a real crossing never goes back.
				const submitted = await submitMood(page, 2)
				return { roundId: submitted.roundId, attempt }
			}, { freshRound: { minSecondsLeft: 30, requireRoom: false } })
			await unpinRoundId(page)
			expect(attempts, 'the boundary must cost the attempt, not the test').toEqual([1, 2])
			expect(outcome.attempt).toBe(2)
		} finally {
			await ctx.close()
		}
	})

	test('a tenant mood submission updates the shared raw aggregate on another replica', async ({ browser }) => {
		test.setTimeout(90_000)
		const ctxA = await browser.newContext({ baseURL: INSTANCE_A })
		const ctxB = await browser.newContext({ baseURL: INSTANCE_B })
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await setSessionTenant(a, 'acme')
			await Promise.all([
				openPrivacy(a, `${INSTANCE_A}/demos/privacy`),
				openPrivacy(b, `${INSTANCE_B}/demos/privacy`)
			])
			await inStableRound(b, async () => {
				const before = await windowRawCount(b)
				await a.getByTestId('pv-submit-5').click()
				await expect(a.getByTestId('pv-submit-note')).toContainText('Submitted 5/5', { timeout: 10_000 })
				await expect.poll(async () => (await rawState(b)).n, { timeout: 10_000 })
					.toBeGreaterThanOrEqual(before.n + 1)
			}, { freshRound: { minSecondsLeft: 15, requireRoom: false } })
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})
})
