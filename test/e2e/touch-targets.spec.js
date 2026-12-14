import { test, expect } from '@playwright/test'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createBoard, openTouchPage, waitForBoardReady, waitForWS, watchWire } from './helpers.js'
import { openSale } from './flash-sales-helpers.js'
import { openKanban, deleteCard } from './kanban-helpers.js'

// The coarse-pointer control floor, enforced across the whole app rather than
// asserted one control at a time.
//
// The per-page touch assertions each pin ONE control on ONE page, which is why
// a hundred controls could sit below the floor while every one of those tests
// passed. The server-rendered pass covers the homepage and top-level demos.
// The hydrated pass also creates a board and opens its rename editor, so the policy
// is checked where it is stated - once, globally - and a page that regresses is
// named with the offending control rather than the suite going quietly green.
//
// Routes come from the filesystem, not a hand-kept list: a new demo is covered
// the moment it exists. A list would have to be remembered, and the finding
// this exists for is precisely a rule nobody remembered.

const DEMOS = fileURLToPath(new URL('../../src/routes/demos', import.meta.url))
const routes = [
	'/',
	...readdirSync(DEMOS, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => `/demos/${entry.name}`)
		.sort()
]

// The floor, and the selector the policy is written against. Kept in step with
// the @media (pointer: coarse) block in src/app.css by hand, because a test
// that derived its own selector from the stylesheet would pass by construction.
const FLOOR = 44
const CONTROLS = '.btn, .input, .select, .file-input, .textarea, .tab, .range, .checkbox, .toggle'
// A checkbox and a toggle are activated by their label as well as their box, so
// the label is a real target and the policy puts the floor there, leaving the
// drawn control alone. Measuring the box for these would flag a control whose
// target is genuinely large enough. Direct parent only, matching the
// `label:has(> .checkbox, > .toggle)` rule the stylesheet actually states - a
// label wrapping a whole row is not the target for any one control in it.
const LABEL_ACTIVATED = '.checkbox, .toggle'
// The label supplies the touch area. Check the rendered size of the
// chosen variant separately so enlarging the drawn control cannot hide
// an undersized label.
const DESIGNED_SIZE = {
	'checkbox-xs': { w: 16, h: 16 },
	'checkbox-sm': { w: 20, h: 20 },
	'checkbox-md': { w: 24, h: 24 },
	'checkbox-lg': { w: 28, h: 28 },
	'checkbox-xl': { w: 32, h: 32 },
	'toggle-xs': { w: 26, h: 16 },
	'toggle-sm': { w: 33, h: 20 },
	'toggle-md': { w: 40, h: 24 },
	'toggle-lg': { w: 47, h: 28 },
	'toggle-xl': { w: 54, h: 32 }
}

async function measureControls(page) {
	return page.evaluate(({ selector, labelActivated, floor }) => {
		const visible = [...document.querySelectorAll(selector)].filter((el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
		const measurements = visible.map((el) => {
			const parent = el.parentElement
			const target = el.matches(labelActivated) && parent?.tagName === 'LABEL' ? parent : el
			const rect = target.getBoundingClientRect()
			// getAttribute, not className: on an SVG element className is
			// an SVGAnimatedString and would stringify to [object].
			const cls = el.getAttribute('class') ?? ''
			return { el, cls, inNavbar: Boolean(el.closest('.navbar')), labelTarget: target !== el, text: (el.textContent ?? '').trim().slice(0, 24), w: rect.width, h: rect.height }
		})
		// Half a pixel of tolerance: a 44px control can measure 43.99
		// after subpixel layout, and failing that would be noise
		// rather than a control anyone can miss with a finger.
		const low = measurements
			.filter((m) => m.h < floor - 0.5 || ((m.labelTarget || /(^|\s)btn(\s|$)/.test(m.cls)) && m.w < floor - 0.5))
			.map(({ el, inNavbar, labelTarget, ...m }) => m)
		// The drawn box of a label-activated control, measured on the
		// control ITSELF rather than on its target. The floor check above
		// is satisfied just as well by a control grown to 44px as by a
		// label carrying the floor around an unchanged one - and the grown
		// control is the redesign the label rule exists to prevent, so the
		// target check alone admits exactly the state the policy forbids.
		// Each control reports which size variant its class declares; the
		// comparison against the designed numbers happens outside, where
		// the failure can name the route.
		const drawn = []
		for (const m of measurements) {
			if (!m.el.matches(labelActivated)) continue
			const own = m.el.getBoundingClientRect()
			const type = m.el.matches('.checkbox') ? 'checkbox' : 'toggle'
			const tokens = m.cls.split(/\s+/)
			const isSize = (t) => new RegExp(`^${type}-(xs|sm|md|lg|xl)$`).test(t)
			// On this coarse rung a pointer-coarse: size variant overrides
			// the plain one, exactly as its media-scoped rule does in the
			// stylesheet. Two size tokens in the same bucket have no single
			// stylesheet winner worth modelling, so the joined name simply
			// misses the designed-size table and gets reported as-is.
			const coarse = tokens.filter((t) => t.startsWith('pointer-coarse:') && isSize(t.slice(15)))
			const plain = tokens.filter(isSize)
			const bucket = coarse.length ? coarse.map((t) => t.slice(15)) : plain
			const variant = bucket.length === 0 ? `${type}-md` : bucket.length === 1 ? bucket[0] : bucket.join('+')
			drawn.push({ cls: m.cls, variant, w: own.width, h: own.height })
		}
		return { low, drawn, count: measurements.length, routeCount: measurements.filter((m) => !m.inNavbar).length }
	}, { selector: CONTROLS, labelActivated: LABEL_ACTIVATED, floor: FLOOR })
}

test.describe('coarse-pointer control floor', () => {
	test('every server-rendered control meets the 44px floor on a touch device', async ({ browser }) => {
		test.setTimeout(180_000)
		// Disable hydration to measure the initial server response independently.
		const { context, page } = await openTouchPage(browser, { javaScriptEnabled: false })
		// This test-owned document has no CSP, so it checks the context's
		// script setting even if the application's policy later changes.
		await page.goto('data:text/html,<script>window.__sweepScriptRan=true</script>')
		expect(await page.evaluate(() => window.__sweepScriptRan === true), 'the server-rendered pass must disable page scripts independently of CSP').toBe(false)
		let delayedStylesheets = 0
		await page.route('**/*.css', async (route) => {
			delayedStylesheets++
			if (delayedStylesheets === 1) await new Promise((resolve) => setTimeout(resolve, 1500))
			await route.continue()
		})
		const offenders = []
		const routeDrawn = {}
		try {
			for (const route of routes) {
				// `load`, not domcontentloaded: with scripts on, the inline boot
				// script waits for the stylesheets above it and holds
				// domcontentloaded back until they apply; with scripts off nothing
				// does, so domcontentloaded can fire before they have.
				const response = await page.goto(route, { waitUntil: 'load' })
				expect([200, 304], route).toContain(response?.status())
				expect(await page.evaluate(() => ({
					theme: document.documentElement.getAttribute('data-theme'),
					booted: Object.keys(window).some((key) => key.startsWith('__sveltekit_')),
					stylesLoaded: [...document.querySelectorAll('link[rel="stylesheet"]')].every((link) => link.sheet !== null)
				})), `${route}: page scripts stay off and stylesheets finish loading`).toEqual({ theme: null, booted: false, stylesLoaded: true })
				const found = await measureControls(page)

				for (const item of found.low) {
					offenders.push(`${route}  ${Math.round(item.w)}x${Math.round(item.h)}  "${item.text}"  [${item.cls}]`)
				}
				if (found.drawn.length > 0) routeDrawn[route] = found.drawn
				expect(found.count, route).toBeGreaterThan(0)
			}
		} finally {
			await context.close()
		}

		expect(delayedStylesheets, 'the load wait must see a delayed stylesheet').toBeGreaterThan(0)
		expect(Object.keys(routeDrawn).length, 'the sweep saw no toggles or checkboxes').toBeGreaterThan(0)
		const redesigned = []
		for (const [route, items] of Object.entries(routeDrawn)) {
			for (const item of items) {
				const designed = DESIGNED_SIZE[item.variant]
				if (!designed) {
					redesigned.push(`${route}  [${item.cls}]  "${item.variant}" has no designed size stated in this sweep`)
				} else if (Math.abs(item.w - designed.w) > 0.5 || Math.abs(item.h - designed.h) > 0.5) {
					redesigned.push(
						`${route}  [${item.cls}]  draws ${Math.round(item.w)}x${Math.round(item.h)}, ${item.variant} is designed ${designed.w}x${designed.h}`
					)
				}
			}
		}
		expect(
			offenders,
			`controls below the ${FLOOR}px coarse-pointer floor:\n${offenders.join('\n')}`
		).toEqual([])
		expect(
			redesigned,
			`selector controls off their designed size (the label is the target; the drawn box must stay exactly as designed):\n${redesigned.join('\n')}`
		).toEqual([])
	})
})

// Routes whose own content renders no daisyUI control matching CONTROLS
// outside the shared root navbar (each still asserts its own route markup).
const NO_ROUTE_CONTROLS = new Set(['/demos/chat', '/demos/cluster-cron'])

test('controls rendered after hydration meet the touch floor and drawn sizes', async ({ browser }) => {
	test.setTimeout(180_000)
	const { context, page } = await openTouchPage(browser)
	const wire = watchWire(page)
	const checked = new Set()
	let isolatedKanban = false
	try {
		const boardPath = await createBoard(page, `Touch controls ${Date.now()}`)
		// All pages share one visitor. Pace full page loads so their initial
		// subscriptions stay inside the 100-RPC / 10-second action budget.
		let nextVisit = Date.now()
		for (const route of [...routes, boardPath]) {
			const pause = nextVisit - Date.now()
			if (pause > 0) await page.waitForTimeout(pause)
			nextVisit = Date.now() + 2_000
			if (route === '/demos/kanban') {
				await openKanban(page)
			} else if (route === '/demos/flash-sales') {
				await openSale(page)
			} else {
				const response = await page.goto(route, { waitUntil: 'load' })
				expect([200, 304], `${route}: document status`).toContain(response?.status())
			}
			await waitForWS(page)
			let todoRow
			try {
				if (route === boardPath) {
					await waitForBoardReady(page)
					await expect(page.getByRole('button', { name: 'Rename board', exact: true })).toBeVisible()
					await expect(page.getByTestId('board-add-note')).toBeVisible()
					checked.add('board')
				} else if (route === '/demos/denials') {
					await page.getByTestId('switch-acme').click()
					await expect(page.getByTestId('append-input')).toBeVisible()
					await expect(page.getByTestId('append-button')).toBeVisible()
					checked.add('denials')
				} else if (route === '/demos/kanban') {
					// This document is shared by every visitor. Only the local harness
					// owns its entire fixture; remote opt-in does not grant that ownership.
					isolatedKanban = process.env.LOCAL_E2E === '1' && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(page.url()).hostname)
					if (isolatedKanban) {
						const ids = await page.locator('[data-testid^="kb-card-"]').evaluateAll((rows) => rows.map((row) => row.dataset.testid.slice('kb-card-'.length)))
						for (const id of ids) await deleteCard(page, id)
						await expect(page.getByTestId('kb-seed-button')).toBeVisible()
						checked.add('kanban')
					} else {
						test.info().annotations.push({ type: 'coverage-skipped', description: 'Kanban empty-board seed control requires isolated LOCAL_E2E fixtures; existing cards are preserved.' })
					}
				} else if (route === '/demos/flash-sales') {
					for (const product of ['phone', 'watch', 'speaker']) await expect(page.getByTestId(`product-buy-${product}`)).toBeVisible()
					checked.add('flash-sales')
				} else if (route === '/demos/todos-rollback') {
					await expect(page.getByTestId('todos')).toHaveAttribute('data-hydrated', 'true')
					const text = `touch-${Date.now()}`
					await page.getByTestId('todo-input').fill(text)
					todoRow = page.getByTestId('todos').locator('li').filter({ hasText: text })
					await page.getByTestId('add-button').click()
					await expect(todoRow.locator('[data-testid^="todo-toggle-"]')).toBeVisible()
					await expect(todoRow.locator('[data-testid^="todo-remove-"]')).toBeVisible()
					await expect(page.getByTestId('clear-button')).toBeVisible()
					checked.add('todos-rollback')
				} else if (route === '/demos/chat') {
					await expect(page.getByTestId('room-link-general')).toBeVisible()
				} else if (route === '/demos/cluster-cron') {
					await expect(page.getByRole('heading', { name: /Cluster cron/i })).toBeVisible()
				}
				// Wait for at least one reply-bearing RPC (excluding one-way fire-and-forget
				// frames like __doc/update whose id is undefined) and require all to settle.
				await expect.poll(
					() => {
						const calls = wire.rpcs.filter((call) => call.id !== undefined)
						return calls.length > 0 && calls.every((call) => call.replyAt !== undefined)
					},
					{ timeout: 5_000, message: `${route}: initial RPC replies did not settle` }
				).toBe(true)
				const refused = wire.rpcs
					.filter((call) => call.id !== undefined && call.ok === false && !(route === '/demos/denials' && call.code === 'FORBIDDEN'))
					.map(({ rpc, code, error }) => ({ rpc, code, error }))
				expect(refused, `${route}: hydrated pass must not hit unexpected RPC refusals`).toEqual([])

				const found = await measureControls(page)
				if (NO_ROUTE_CONTROLS.has(route)) {
					expect(found.routeCount, `${route}: listed in NO_ROUTE_CONTROLS but rendered route controls`).toBe(0)
				} else {
					expect(found.routeCount, `${route}: hydrated pass must measure route-owned controls outside the navbar`).toBeGreaterThan(0)
				}
				expect(found.low, `${route}: hydrated controls below the touch floor`).toEqual([])
				for (const item of found.drawn) {
					const designed = DESIGNED_SIZE[item.variant]
					expect(designed, `${route}: ${item.variant} must name a designed size`).toBeDefined()
					expect(Math.abs(item.w - designed.w), `${route}: ${item.cls} drawn width`).toBeLessThanOrEqual(0.5)
					expect(Math.abs(item.h - designed.h), `${route}: ${item.cls} drawn height`).toBeLessThanOrEqual(0.5)
				}
				if (route === boardPath) {
					await page.getByRole('button', { name: 'Rename board', exact: true }).click()
					const editor = page.getByRole('textbox', { name: 'Board name', exact: true })
					await expect(editor).toBeVisible()
					const editing = await measureControls(page)
					expect(editing.routeCount, 'board rename state must measure route-owned controls outside the navbar').toBeGreaterThan(0)
					expect(editing.low, 'board rename controls below the touch floor').toEqual([])
					await editor.press('Enter')
				}
			} finally {
				if (todoRow && await todoRow.count() > 0) {
					await todoRow.locator('[data-testid^="todo-remove-"]').click({ timeout: 5_000 })
					await expect(todoRow).toHaveCount(0, { timeout: 5_000 })
				}
			}
		}
		expect([...checked].sort()).toEqual(['board', 'denials', 'flash-sales', ...(isolatedKanban ? ['kanban'] : []), 'todos-rollback'])
	} finally {
		await context.close()
	}
})
