import { test, expect } from '@playwright/test'
import { expectTouchTarget, openTouchPage, refuseRpc, waitForWS, watchWire } from './helpers.js'
import { setSessionTenant } from './tenants-helpers.js'
import { countWebSocketMessages, sampleRemoteMotion } from './arena-motion.js'
import { watchArena, waitForSpawn } from './arena-wire.js'

// A `border` class paints nothing if its colour is transparent, so asking
// whether an element HAS a border class answers a different question from
// whether it draws a visible edge. Reads the alpha out of a computed colour.
function alphaOf(color) {
	const match = color.match(/rgba?\(([^)]+)\)/)
	if (!match) return 1
	const parts = match[1].split(',').map((value) => parseFloat(value))
	return parts.length > 3 ? parts[3] : 1
}

function collectErrors(page) {
	const errors = []
	page.on('pageerror', (err) => errors.push(`pageerror: ${err?.message ?? err}`))
	page.on('console', (msg) => {
		if (msg.type() === 'error' && !/Failed to load resource|favicon/i.test(msg.text())) errors.push(`console: ${msg.text()}`)
	})
	return errors
}

async function open(page) {
	watchWire(page)
	await page.goto('/demos/arena')
	await waitForWS(page)
	await expect(page.getByTestId('arena-me')).toBeVisible({ timeout: 15_000 })
}

async function hud(page) {
	const text = (await page.getByTestId('arena-hud').textContent()) ?? ''
	const match = text.match(/receiving\s+(\d+)\s+of\s+(\d+)\s+entities\s+\((\d+)% culled\)/)
	return match
		? { receiving: Number(match[1]), total: Number(match[2]), culled: Number(match[3]) }
		: { receiving: -1, total: -1, culled: -1 }
}

async function position(page) {
	const me = page.getByTestId('arena-me')
	return { x: Number(await me.getAttribute('data-x')), y: Number(await me.getAttribute('data-y')) }
}

async function hold(page, key, ms = 500) {
	await page.keyboard.down(key)
	await page.waitForTimeout(ms)
	await page.keyboard.up(key)
}

async function camera(page) {
	const text = (await page.getByTestId('arena-cam').textContent()) ?? ''
	const match = text.match(/cam\s+(\d+),\s+(\d+)/)
	return match ? { x: Number(match[1]), y: Number(match[2]) } : { x: NaN, y: NaN }
}

test.describe('/demos/arena', () => {
	test('the population stream follows joins in the same smooth world', async ({ browser }) => {
		const contexts = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()])
		try {
			const [a, b, joiner] = await Promise.all(contexts.map(ctx => ctx.newPage()))
			await Promise.all([setSessionTenant(a, 'acme'), setSessionTenant(b, 'globex'), setSessionTenant(joiner, 'acme')])
			await Promise.all([open(a), open(b)])
			await expect.poll(async () => [(await hud(a)).total, (await hud(b)).total], { timeout: 15_000 }).toEqual([150, 150])
			await open(joiner)
			await expect.poll(async () => [(await hud(a)).total, (await hud(joiner)).total], { timeout: 15_000 }).toEqual([151, 151])
			await expect(b.getByTestId('arena-hud')).toContainText('of 150 entities')
			await contexts[2].close()
			await expect.poll(async () => (await hud(a)).total, { timeout: 15_000 }).toBe(150)
		} finally {
			await Promise.all(contexts.map(ctx => ctx.close()))
		}
	})

	test('a population count refused during an admission cooldown fills the HUD on the same connection afterwards', async ({ page }) => {
		const refused = await refuseRpc(page, 'demos/arena/populationCount', { retryAfter: 3000 })
		await open(page)
		await expect.poll(() => refused.attempts).toBe(1)
		await expect(page.getByTestId('arena-hud')).toHaveText(/receiving \d+ entities \(population unavailable\)/)
		await expect.poll(async () => (await hud(page)).total, { timeout: 15_000 }).toBeGreaterThanOrEqual(150)
		await expect(page.getByTestId('arena-error')).toHaveCount(0)
		const { receiving, total } = await hud(page)
		expect(receiving, 'the readout reports a culled share of the world').toBeLessThan(total)
		expect(refused.attempts).toBe(2)
		expect(refused.at[1] - refused.at[0]).toBeGreaterThanOrEqual(3000)
		expect(refused.connections).toBe(1)
	})

	test('renders the complete world, own/remote entities, honest HUD math, legend, and controls without errors', async ({ page }) => {
		const errors = collectErrors(page)
		await open(page)
		await expect(page.getByRole('heading', { level: 1 })).toHaveText('Arena: area-of-interest culling')
		const viewport = page.getByTestId('arena-viewport')
		await expect(viewport).toBeVisible()
		await expect(page.getByTestId('arena-fringe-ring')).toHaveAttribute('r', '300')
		await expect(page.getByTestId('arena-fringe-ring')).toHaveAttribute('stroke-dasharray', '8 7')
		await expect(page.getByTestId('arena-cull-ring')).toHaveAttribute('r', '420')
		expect(await viewport.evaluate((svg) => {
			const box = svg.viewBox.baseVal
			const ring = svg.querySelector('[data-testid="arena-cull-ring"]')
			return {
				viewBox: [box.width, box.height],
				leftArc: Number(ring.getAttribute('cx')) - Number(ring.getAttribute('r')),
				rightArc: Number(ring.getAttribute('cx')) + Number(ring.getAttribute('r'))
			}
		})).toEqual({ viewBox: [900, 600], leftArc: 30, rightArc: 870 })
		await expect(page.getByTestId('arena-radius-legend')).toContainText('fringe starts at 300')
		await expect(page.getByTestId('arena-radius-legend')).toContainText('delivery stops at 420')
		// The three fill colors name themselves; the stale swatch keeps a
		// full-opacity border so it survives the dark theme.
		await expect(page.getByTestId('arena-kind-legend')).toContainText('you')
		await expect(page.getByTestId('arena-kind-legend')).toContainText('NPC')
		await expect(page.getByTestId('arena-kind-legend')).toContainText('another visitor')
		await expect(page.getByTestId('arena-stale-swatch')).toHaveClass(/border/)
		// The world has texture and an overview: 300-unit grid lines plus
		// a minimap with the camera window and the received set.
		expect(await page.getByTestId('arena-grid-line').count()).toBe(12)
		await expect(page.getByTestId('arena-minimap')).toBeVisible()
		await expect(page.getByTestId('arena-minimap-view')).toBeVisible()
		await expect(page.getByTestId('arena-minimap-me')).toBeVisible()
		// The minimap's whole claim is that it draws the RECEIVED set, with the
		// dark remainder standing for what culling withheld. A visible frame,
		// camera window and own dot prove none of that: the entity dots can be
		// removed entirely and every assertion above still passes. Compare the
		// drawn dots against the HUD's own count, read in ONE evaluate so a
		// moving entity cannot race the two reads apart.
		const drawn = await page.evaluate(() => {
			const text = document.querySelector('[data-testid="arena-hud"]')?.textContent ?? ''
			return {
				dots: document.querySelectorAll('[data-testid="arena-minimap-entity"]').length,
				receiving: Number(text.match(/receiving\s+(\d+)/)?.[1] ?? -1)
			}
		})
		expect(drawn.dots, 'the minimap draws no received entities at all').toBeGreaterThan(0)
		expect(drawn.dots, 'the minimap must draw exactly the received set the HUD reports').toBe(drawn.receiving)
		// The count above is a DOM count, which a hidden node would still
		// satisfy, so confirm the dots are actually painted.
		await expect(
			page.getByTestId('arena-minimap-entity').first(),
			'the minimap entity dots are in the DOM but not painted'
		).toBeVisible()
		await expect(page.getByTestId('arena-radius-note')).toContainText('beyond its top and bottom edges')
		await expect(page.getByTestId('arena-remote').first()).toBeVisible()
		await expect.poll(async () => (await hud(page)).total, { timeout: 15_000 }).toBeGreaterThanOrEqual(150)
		const values = await hud(page)
		expect(values.receiving).toBeGreaterThan(0)
		expect(values.receiving).toBeLessThan(values.total)
		expect(values.culled).toBeGreaterThan(0)
		expect(values.culled).toBeLessThanOrEqual(100)
		await expect(page.getByText('WASD / arrows to move', { exact: true })).toBeVisible()
		await expect(page.getByTestId('arena-spectate-toggle')).not.toBeChecked()
		await expect(page.getByTestId('arena-error')).toHaveCount(0)
		expect(errors).toEqual([])
	})

	// The map is meant to show four things; the interest circle was
	// the one still missing. It is also the only one that carries the demo's
	// actual claim - culling follows where the CAMERA looks, not where the
	// entity is - so drawing it is half the job and pinning that it tracks the
	// camera is the other half.
	test('the minimap draws the camera interest circle, and it tracks the camera rather than the entity', async ({ page }) => {
		const wire = watchArena(page)
		await open(page)
		const circle = page.getByTestId('arena-minimap-interest')
		const mapMe = page.getByTestId('arena-minimap-me')
		await expect(circle).toBeVisible()

		const attrs = (loc, ...names) =>
			loc.evaluate((el, ns) => Object.fromEntries(ns.map((n) => [n, Number(el.getAttribute(n))])), names)

		// Derive the map's scale from the page rather than restating the
		// 2400x1600 -> 180x120 numbers here. A test carrying its own copy of
		// them agrees with a resized map that has silently become wrong.
		const world = await waitForSpawn(page, wire)
		const me0 = await attrs(mapMe, 'cx', 'cy')
		const scale = me0.cx / world.x
		expect(scale, 'could not derive the minimap scale from the page').toBeGreaterThan(0)

		// The radius the page ADVERTISES to the visitor, read from the legend,
		// so the drawn circle and the caption cannot quietly disagree.
		const legend = (await page.getByTestId('arena-radius-legend').textContent()) ?? ''
		const advertised = Number(legend.match(/delivery stops at (\d+)/)?.[1])
		expect(advertised, 'the radius legend no longer names the delivery radius').toBeGreaterThan(0)

		const c0 = await attrs(circle, 'cx', 'cy', 'r')
		expect(c0.r, 'the interest circle is not the radius the legend advertises').toBeCloseTo(advertised * scale, 0)
		// Not spectating, so the interest centre is the entity.
		expect(c0.cx).toBeCloseTo(me0.cx, 0)
		expect(c0.cy).toBeCloseTo(me0.cy, 0)

		// Spectating decouples the two. A circle pinned to the entity dot
		// satisfies every assertion above and fails here.
		await page.getByTestId('arena-spectate-toggle').click()
		await expect(page.getByTestId('arena-spectate-toggle')).toBeChecked()
		const { width: mapW } = await attrs(page.getByTestId('arena-minimap').locator('rect').first(), 'width')
		const cam0 = await camera(page)
		// Pan toward the middle of the world, so the camera cannot clamp at an
		// edge and leave this asserting against a move that never happened.
		await page.getByTestId(cam0.x > mapW / scale / 2 ? 'arena-pan-left' : 'arena-pan-right').click()
		await expect.poll(async () => (await camera(page)).x).not.toBe(cam0.x)

		const cam1 = await camera(page)
		const c1 = await attrs(circle, 'cx', 'cy', 'r')
		const me1 = await attrs(mapMe, 'cx', 'cy')
		expect(cam1.x, 'the camera never left the entity, so nothing was decoupled').not.toBe(world.x)
		expect(c1.cx, 'the interest circle did not follow the camera').toBeCloseTo(cam1.x * scale, 0)
		expect(me1.cx, 'the entity dot moved, so spectate is not leaving the entity alone').toBeCloseTo(world.x * scale, 0)
	})

	// The legend is three labelled chips using the same fills as the
	// dots. Naming the labels proves the chips exist; it says nothing about
	// the colours, and a legend that names the wrong colour is worse than no
	// legend, because the visitor believes it. Compare the RESOLVED colours -
	// a class-name comparison could not do this anyway, since the chips paint
	// with `bg-*` and the dots with `fill-*`.
	test('the kind legend paints the same colours the dots do', async ({ page }) => {
		await open(page)
		await expect(page.getByTestId('arena-remote').first()).toBeVisible()

		const swatches = await page.getByTestId('arena-kind-swatch').evaluateAll((els) =>
			Object.fromEntries(els.map((el) => [el.dataset.kind, getComputedStyle(el).backgroundColor]))
		)
		expect(Object.keys(swatches).sort()).toEqual(['npc', 'visitor', 'you'])
		// A legend that paints two kinds the same colour distinguishes nothing,
		// and would otherwise satisfy every equality below.
		expect(
			new Set(Object.values(swatches)).size,
			`the three legend swatches are not three distinct colours: ${JSON.stringify(swatches)}`
		).toBe(3)

		const meFill = await page.getByTestId('arena-me').evaluate((el) => getComputedStyle(el).fill)
		expect(meFill, 'the "you" chip does not match your own dot').toBe(swatches.you)

		const npcFill = await page.locator('[data-testid="arena-remote"][data-kind="npc"]').first()
			.evaluate((el) => getComputedStyle(el).fill)
		expect(npcFill, 'the NPC chip does not match the NPC dots').toBe(swatches.npc)

		// Any visitor dot that happens to be on screen is checked here too, but
		// a single-page run usually has none, so this loop can run zero times
		// and proves nothing on its own. The test below is what actually
		// exercises that row, by putting a second visitor inside this client's
		// interest radius on purpose.
		const visitors = page.locator('[data-testid="arena-remote"][data-kind="visitor"]')
		for (let i = 0; i < await visitors.count(); i++) {
			expect(
				await visitors.nth(i).evaluate((el) => getComputedStyle(el).fill),
				'a visitor dot does not match the "another visitor" chip'
			).toBe(swatches.visitor)
		}
	})

	// The third row of the legend is the one that matters most: a teal dot,
	// another live visitor, which is the multiplayer payoff and passes
	// unexplained. Leaving its colour checked only when a visitor happens
	// to be on screen leaves that case unexercised. Spawns are
	// hash-scattered across a 2400x1600 world and the interest radius is 420,
	// so two visitors essentially never share a neighbourhood by luck. Rather
	// than hope for one, this brings them together: spectate pans the area of
	// interest independently of the entity, which is precisely the control the
	// demo provides for looking somewhere else.
	test('another visitor drawn on screen carries the colour its legend chip advertises', async ({ browser }) => {
		test.setTimeout(120_000)
		const ctxA = await browser.newContext()
		const ctxB = await browser.newContext()
		const a = await ctxA.newPage()
		const b = await ctxB.newPage()
		try {
			await open(a)
			await open(b)
			// B idles; only NPCs drift, so its entity stays where it spawned
			// and remains a fixed target to pan onto.
			const target = await position(b)

			await a.getByTestId('arena-spectate-toggle').click()
			await expect(a.getByTestId('arena-spectate-toggle')).toBeChecked()

			// Closed loop on the camera readout rather than a computed number
			// of clicks: pan steps clamp at the world edges, so counting clicks
			// from the starting distance silently under-shoots near a border.
			// 200 units on each axis puts the camera about 283 away at worst,
			// inside the 420 the server culls by.
			const NEAR = 200
			for (let i = 0; i < 60; i++) {
				const cam = await camera(a)
				const dx = target.x - cam.x
				const dy = target.y - cam.y
				if (Math.abs(dx) <= NEAR && Math.abs(dy) <= NEAR) break
				if (Math.abs(dx) > NEAR) await a.getByTestId(dx > 0 ? 'arena-pan-right' : 'arena-pan-left').click()
				if (Math.abs(dy) > NEAR) await a.getByTestId(dy > 0 ? 'arena-pan-down' : 'arena-pan-up').click()
			}
			const cam = await camera(a)
			expect(
				Math.hypot(target.x - cam.x, target.y - cam.y),
				'the camera never got within the interest radius of the other visitor'
			).toBeLessThan(420)

			// Unconditional: if no visitor dot is drawn, this fails rather than
			// skipping the assertion it exists to make.
			const visitor = a.locator('[data-testid="arena-remote"][data-kind="visitor"]').first()
			await expect(visitor, 'no other visitor was drawn inside the interest radius').toBeVisible({ timeout: 20_000 })

			const chip = a.getByTestId('arena-kind-swatch').and(a.locator('[data-kind="visitor"]'))
			const chipColour = await chip.evaluate((el) => getComputedStyle(el).backgroundColor)
			const dotColour = await visitor.evaluate((el) => getComputedStyle(el).fill)
			expect(dotColour, 'the "another visitor" chip does not match a real visitor dot').toBe(chipColour)

			// The same dot must not be painted like the other two kinds, or the
			// equality above would hold for a legend that says nothing.
			const meColour = await a.getByTestId('arena-me').evaluate((el) => getComputedStyle(el).fill)
			const npcColour = await a.locator('[data-testid="arena-remote"][data-kind="npc"]').first()
				.evaluate((el) => getComputedStyle(el).fill)
			expect(dotColour).not.toBe(meColour)
			expect(dotColour).not.toBe(npcColour)
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close()])
		}
	})

	test('WASD and arrow aliases move the predicted own dot in all four directions', async ({ page }) => {
		const errors = collectErrors(page)
		await open(page)
		await page.waitForTimeout(1_000)
		let before = await position(page)
		await hold(page, 'd')
		await expect.poll(async () => (await position(page)).x).toBeGreaterThan(before.x)
		before = await position(page)
		await hold(page, 'ArrowDown')
		await expect.poll(async () => (await position(page)).y).toBeGreaterThan(before.y)
		before = await position(page)
		await hold(page, 'a')
		await expect.poll(async () => (await position(page)).x).toBeLessThan(before.x)
		before = await position(page)
		await hold(page, 'ArrowUp')
		await expect.poll(async () => (await position(page)).y).toBeLessThan(before.y)
		expect(errors).toEqual([])
	})

	test('phone visitors get 44px touch controls that move the predicted player', async ({ page }) => {
		await page.setViewportSize({ width: 390, height: 844 })
		await open(page)
		const pad = page.getByTestId('arena-move-pad')
		await expect(pad).toBeVisible()
		const controls = pad.getByRole('button')
		await expect(controls).toHaveCount(4)
		for (const control of await controls.all()) {
			const box = await control.boundingBox()
			expect(box.width).toBeGreaterThanOrEqual(44)
			expect(box.height).toBeGreaterThanOrEqual(44)
		}

		// Selecting by accessible name proves the handlers are wired but says
		// nothing about where the buttons actually SIT. Grid auto-placement had
		// them rendering as a scrambled cross - left drawn where right belongs -
		// and a name-only test passed straight through it. Assert the geometry.
		const boxes = {}
		for (const dir of ['up', 'left', 'down', 'right']) {
			boxes[dir] = await pad.getByTestId(`arena-move-${dir}`).boundingBox()
		}
		expect(boxes.left.x).toBeLessThan(boxes.up.x)
		expect(boxes.up.x).toBeLessThan(boxes.right.x)
		expect(Math.round(boxes.down.x)).toBe(Math.round(boxes.up.x))
		expect(boxes.up.y).toBeLessThan(boxes.down.y)
		expect(Math.round(boxes.left.y)).toBe(Math.round(boxes.down.y))
		expect(Math.round(boxes.right.y)).toBe(Math.round(boxes.down.y))

		// Press and hold: the pad feeds the same held-key set the keyboard does,
		// so movement continues while held rather than stepping once per tap.
		let before = await position(page)
		await pad.getByTestId('arena-move-right').dispatchEvent('pointerdown')
		await expect.poll(async () => (await position(page)).x).toBeGreaterThan(before.x)
		await pad.getByTestId('arena-move-right').dispatchEvent('pointerup')
		before = await position(page)
		await pad.getByTestId('arena-move-up').dispatchEvent('pointerdown')
		await expect.poll(async () => (await position(page)).y).toBeLessThan(before.y)
		await pad.getByTestId('arena-move-up').dispatchEvent('pointerup')
		// Releasing stops movement: the held set must not latch. Commands
		// already in flight (and the server reconcile of the predicted dot)
		// may nudge the position for a moment after pointerup, so wait for
		// two consecutive samples 300ms apart to agree - a latched key keeps
		// moving at ~180 units/sec and can never satisfy that, so the poll
		// times out instead of a single too-early sample passing or failing
		// on the reconcile tail.
		await expect.poll(async () => {
			const a = (await position(page)).y
			await page.waitForTimeout(300)
			return (await position(page)).y - a
		}, { timeout: 10_000 }).toBe(0)
	})

	test('Spectate exposes all pan controls with clamped 160-unit steps and suppresses player movement', async ({ page }) => {
		await open(page)
		await page.getByTestId('arena-spectate-toggle').click()
		await expect(page.getByTestId('arena-spectate-toggle')).toBeChecked()
		const start = await camera(page)
		await page.getByTestId('arena-pan-right').click()
		let current = await camera(page)
		expect(current.x).toBe(Math.min(2400, start.x + 160))
		await page.getByTestId('arena-pan-down').click()
		const afterDown = await camera(page)
		expect(afterDown.y).toBe(Math.min(1600, current.y + 160))
		await page.getByTestId('arena-pan-left').click()
		current = await camera(page)
		expect(current.x).toBe(Math.max(0, afterDown.x - 160))
		await page.getByTestId('arena-pan-up').click()
		current = await camera(page)
		expect(current.y).toBe(Math.max(0, afterDown.y - 160))

		// The pan controls are a real d-pad: up sits centered ABOVE the
		// left/down/right row, at btn-sm size, spatial mapping intact.
		const box = async (id) => await page.getByTestId(id).boundingBox()
		const [up, left, down, right] = await Promise.all([
			box('arena-pan-up'), box('arena-pan-left'), box('arena-pan-down'), box('arena-pan-right')
		])
		expect(up.y + up.height).toBeLessThanOrEqual(down.y + 1)
		expect(Math.abs(up.x - down.x)).toBeLessThan(2)
		expect(Math.abs(left.y - down.y)).toBeLessThan(2)
		expect(Math.abs(right.y - down.y)).toBeLessThan(2)
		expect(up.height).toBeGreaterThanOrEqual(30)

		// The keys that just moved the world do not go dead in spectate:
		// they pan the camera while the own dot stays put.
		const own = await position(page)
		const camBefore = await camera(page)
		await hold(page, 'ArrowRight')
		expect(await position(page)).toEqual(own)
		await expect.poll(async () => (await camera(page)).x).toBeGreaterThan(camBefore.x)
		await page.getByTestId('arena-spectate-toggle').click()
		await expect(page.getByTestId('arena-cam')).toHaveCount(0)
		await expect(page.getByTestId('arena-spectate-toggle')).not.toBeChecked()
	})

	// Remote dots have to move at the display rate, interpolated between
	// packets, not jump once per packet and freeze in between. A plain
	// "fraction of frames with motion" cannot tell the two apart: stepping
	// moves on (packet rate / frame rate) of frames, which climbs toward any
	// threshold as the frame rate drops, and one interpolating dot among
	// twenty stepping ones puts motion on every frame. So the verdict is per
	// dot, and only on frames no packet can explain (see arena-motion.js):
	// stepping cannot move a dot on those frames at all.
	test('remote dots keep moving between packets instead of stepping on each one', async ({ page }) => {
		test.setTimeout(45_000)
		await countWebSocketMessages(page)
		await open(page)
		await expect.poll(() => page.getByTestId('arena-remote').count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(5)
		await page.waitForTimeout(2_000)

		const motion = await sampleRemoteMotion(page)
		// Without packets arriving there is nothing to interpolate, and
		// without enough quiet frames or dots the share below means nothing.
		expect(motion.packets, motion.summary).toBeGreaterThan(20)
		expect(motion.meanDots, motion.summary).toBeGreaterThanOrEqual(5)
		expect(motion.quiet, motion.summary).toBeGreaterThanOrEqual(30)
		expect(motion.compared, motion.summary).toBeGreaterThanOrEqual(150)
		expect(motion.movedShare, motion.summary).toBeGreaterThanOrEqual(0.9)
	})

	test('interest cull settles bounded after panning across the world', async ({ page }) => {
		test.setTimeout(45_000)
		await open(page)
		await page.waitForTimeout(3_000)
		await page.getByTestId('arena-spectate-toggle').click()
		for (let i = 0; i < 60; i++) {
			await page.getByTestId('arena-pan-right').click()
			await page.getByTestId('arena-pan-down').click()
		}
		await expect.poll(async () => (await hud(page)).receiving, {
			message: 'received set should settle after panning',
			timeout: 12_000
		}).toBeLessThan(60)
	})

	// The geometry pin above asserts up.height >= 30 on a FINE pointer, where
	// btn-sm already clears 30 - so the coarse-pointer floor, which is the
	// whole size half of this control's contract, went unmeasured. Strip the
	// pointer-coarse classes and that pin still passes; this one does not.
	test('the pan d-pad meets the 44px floor on a coarse-pointer rung', async ({ browser }) => {
		const { context, page } = await openTouchPage(browser)
		try {
			await open(page)
			// The d-pad exists only in spectate mode.
			await page.getByTestId('arena-spectate-toggle').click()
			await expect(page.getByTestId('arena-pan-grid')).toBeVisible()
			for (const direction of ['up', 'left', 'down', 'right']) {
				await expectTouchTarget(page.getByTestId(`arena-pan-${direction}`))
			}
		} finally {
			await context.close()
		}
	})

	// The stale chip is a quarter-opacity fill that used to disappear into a
	// dark card. The fix keeps the alpha on the FILL and gives the element a
	// full-opacity border, so the chip still reads as a chip. Asserting the
	// `border` CLASS proves nothing: a border class with a transparent colour
	// paints no edge at all, and that state passes a class check. Ask instead
	// whether an edge is actually painted, in both themes, since a swatch that
	// only survives one of them has not solved the problem.
	test('the stale swatch paints a visible edge in both themes', async ({ page }) => {
		await open(page)
		for (const theme of ['light', 'dark']) {
			await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme)
			const edge = await page.getByTestId('arena-stale-swatch').evaluate((el) => {
				const style = getComputedStyle(el)
				return {
					color: style.borderTopColor,
					width: parseFloat(style.borderTopWidth),
					style: style.borderTopStyle
				}
			})
			expect(edge.width, `the stale swatch has no border width in ${theme}`).toBeGreaterThan(0)
			expect(edge.style, `the stale swatch border is not drawn in ${theme}`).not.toBe('none')
			expect(
				alphaOf(edge.color),
				`the stale swatch border is ${edge.color} in ${theme}, which paints no visible edge`
			).toBeGreaterThan(0.2)
		}
	})
})
