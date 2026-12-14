import { test, expect } from '@playwright/test'
import {
	DEMO_SLUGS,
	NOTE_COLORS,
	VERSION_06_SLUGS,
	boardCard,
	createBoardFromHome,
	demoTile,
	expectBoardCard,
	expectBoardPresence,
	navigateHome,
	navbarIdentity,
	openHome
} from './home-helpers.js'
import { expectReadableText, expectTouchTarget, openTouchPage, refuseRpc, waitForWS } from './helpers.js'

test.describe('home + gallery', () => {
	test('a hundred home cards share their countdown and board-count subscription', async ({ page }) => {
		const requests = []
		const boards = Array.from({ length: 100 }, (_, i) => ({
			board_id: crypto.randomUUID(), title: 'Clock ' + i,
			slug: 'home-clock-' + i, last_activity: new Date().toISOString()
		}))
		await page.addInitScript(() => {
			const schedule = window.setInterval.bind(window)
			window['countdownIntervals'] = 0
			window.setInterval = (callback, delay, ...args) => {
				if (delay === 1000) window['countdownIntervals']++
				return schedule(callback, delay, ...args)
			}
		})
		await page.routeWebSocket(/\/ws(\?|$)/, socket => {
			const upstream = socket.connectToServer()
			socket.onMessage(payload => {
				requests.push(String(payload))
				upstream.send(payload)
			})
			upstream.onMessage(payload => {
				let frame
				try { frame = JSON.parse(String(payload)) }
				catch { socket.send(payload); return }
				// Replace only the board-list snapshot. The application opens
				// and maintains all its normal streams against the real server.
				const replace = value => {
					if (!value || typeof value !== 'object') return false
					if (value.ok && value.topic === 'boards' && Array.isArray(value.data)) {
						value.data = boards
						return true
					}
					return Object.values(value).some(replace)
				}
				socket.send(replace(frame) ? JSON.stringify(frame) : payload)
			})
		})
		await openHome(page)
		const cards = page.locator('a[href^="/board/home-clock-"]')
		await expect(cards).toHaveCount(100)
		await expect(cards.locator('.countdown')).toHaveCount(100)
		// Observe a real tick on the final card before checking for late subscriptions.
		const last = cards.last().locator('.countdown')
		const initial = await last.textContent()
		await expect(last).not.toHaveText(initial)
		expect(await page.evaluate(() => window['countdownIntervals'])).toBe(1)
		await expect(cards.locator('.countdown [aria-live]')).toHaveCount(0)
		const wire = requests.join(' ')
		expect(wire.match(/gallery\/boardCounts/g)).toHaveLength(1)
		expect(wire).not.toMatch(/observeBoard|__presence:board:|__presence:global|gallery\/recipients/)
	})

	test('the persistent example board identifies itself and explains note retention', async ({ page }) => {
		await openHome(page)
		const main = page.getByRole('main')
		await expect(main).toHaveCount(1)
		await expect(main.getByTestId('home-boards')).toBeVisible()
		await expect(main.getByTestId('demos-list')).toBeVisible()
		const example = page.locator('a[href="/board/stress-me-out"]')
		await expect(example.getByTestId('shared-example-board')).toHaveText('Shared example')
		await expect(page.getByTestId('home-boards')).toContainText('removes notes after 24 hours')
	})

	test('the home link names the demo once with or without the wordmark', async ({ page }) => {
		await openHome(page)
		const home = page.locator('.navbar a[href="/"]')
		for (const width of [320, 390, 420, 1280]) {
			await page.setViewportSize({ width, height: 800 })
			await expect(home).toBeVisible()
			await expect(home).toHaveAccessibleName('Svelte Realtime Demo')
		}
	})

	test('navbar identity, connection, default colors, GitHub, and theme all work', async ({ browser, page }) => {
		await openHome(page)
		await expect(page.locator('.navbar')).toBeVisible()
		await expect(page.locator('.navbar img[alt="svelte-realtime"]')).toHaveAttribute('src', '/svelte_orange_logo_only.png')
		await expect(page.locator('.navbar a[href="/"]')).toContainText('Svelte Realtime Demo')
		await expect(page.getByRole('button', { name: 'Connection status: Live updates connected' })).toBeVisible()

		const { text, token, cookie } = await navbarIdentity(page)
		expect(text.trim().split(/\s+/)).toHaveLength(2)
		expect(token.length).toBeGreaterThan(20)
		expect(() => JSON.parse(decodeURIComponent(token))).toThrow()
		expect(cookie.path).toBe('/')
		const iconColor = await page.locator('.navbar .font-medium').locator('..').locator('svg').evaluate((element) => getComputedStyle(element).color)
		expect(iconColor).toMatch(/^rgb\(\d+, \d+, \d+\)$/)

		const colorButtons = page.getByRole('button', { name: /Set default note color:/ })
		await expect(colorButtons).toHaveCount(NOTE_COLORS.length)
		for (const [index, color] of NOTE_COLORS.entries()) {
			const box = await colorButtons.nth(index).boundingBox()
			expect(box).toMatchObject({ width: 24, height: 24 })
			await colorButtons.nth(index).click()
			expect(await page.evaluate(() => localStorage.getItem('noteColor'))).toBe(color)
		}
		await page.reload()
		await waitForWS(page)
		expect(await page.evaluate(() => localStorage.getItem('noteColor'))).toBe(NOTE_COLORS.at(-1))
		await expect(colorButtons.nth(NOTE_COLORS.length - 1)).toHaveClass(/border-primary/)

		const shell = page.locator('.min-h-dvh')
		const light = await shell.evaluate((element) => getComputedStyle(element).backgroundColor)
		const theme = page.locator('.theme-controller')
		await page.locator('label.swap').click()
		await expect(theme).toBeChecked()
		const dark = await shell.evaluate((element) => getComputedStyle(element).backgroundColor)
		expect(dark).not.toBe(light)
		await page.locator('label.swap').click()
		await expect(theme).not.toBeChecked()
		await expect.poll(() => shell.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(light)

		const github = page.locator('.navbar a[href="https://github.com/lanteanio/svelte-realtime-demo"]')
		await expect(github).toHaveAttribute('target', '_blank')
		await expect(github).toHaveAttribute('rel', 'noopener')

		const ctx = await browser.newContext()
		const other = await ctx.newPage()
		try {
			await openHome(other)
			const otherIdentity = await navbarIdentity(other)
			expect(otherIdentity.token).not.toBe(token)
			expect(otherIdentity.text.trim().split(/\s+/)).toHaveLength(2)
			for (const current of [page, other]) {
				const badge = current.locator('.navbar-end').getByText(/^\d+ online$/)
				await expect.poll(async () => Number.parseInt(await badge.textContent(), 10)).toBeGreaterThanOrEqual(2)
			}
		} finally {
			await ctx.close()
		}

		const beforeNavigation = (await navbarIdentity(page)).token
		await demoTile(page, 'checkout').click()
		await page.waitForURL('/demos/checkout')
		expect((await navbarIdentity(page)).token).toBe(beforeNavigation)
		await page.reload()
		expect((await navbarIdentity(page)).token).toBe(beforeNavigation)
		await navigateHome(page)
	})

	test('product framing names the family and links the repos in text, not only as an icon', async ({ page }) => {
		await openHome(page)
		const realtime = page.getByTestId('framing-link-realtime')
		const adapter = page.getByTestId('framing-link-adapter')
		// Textual destinations, not a bare icon, so that a first-time visitor
		// has a readable path off the page.
		await expect(realtime).toHaveText('svelte-realtime')
		await expect(realtime).toHaveAttribute('href', 'https://github.com/lanteanio/svelte-realtime')
		await expect(adapter).toHaveText('svelte-adapter-uws')
		await expect(adapter).toHaveAttribute('href', 'https://github.com/lanteanio/svelte-adapter-uws')
		for (const link of [realtime, adapter]) {
			await expect(link).toHaveAttribute('rel', 'noopener')
			await expect(link).toBeVisible()
		}
	})

	test('theme choice survives reload and new tabs, and falls back to the OS preference', async ({ browser }) => {
		const context = await browser.newContext()
		try {
			const page = await context.newPage()
			await openHome(page)
			await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')

			// Toggling must STORE the choice, not merely apply it in place.
			await page.locator('label.swap').click()
			await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
			await expect.poll(() => page.evaluate(() => localStorage.getItem('theme'))).toBe('dark')

			// Capture the theme at the moment the document becomes interactive -
			// that is after the head bootstrap but before hydration, so it proves
			// the restore happens pre-paint rather than in the Svelte component.
			await page.addInitScript(() => {
				window.__themeAtInteractive = null
				document.addEventListener('readystatechange', () => {
					if (document.readyState === 'interactive' && window.__themeAtInteractive === null) {
						window.__themeAtInteractive = document.documentElement.dataset.theme ?? null
					}
				})
			})
			await page.reload()
			await waitForWS(page)
			expect(await page.evaluate(() => window.__themeAtInteractive)).toBe('dark')
			await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
			await expect(page.locator('.theme-controller')).toBeChecked()

			// A second tab on the same origin restores the same choice.
			const secondTab = await context.newPage()
			await openHome(secondTab)
			await expect(secondTab.locator('html')).toHaveAttribute('data-theme', 'dark')
			await expect(secondTab.locator('.theme-controller')).toBeChecked()
			await secondTab.close()
		} finally {
			await context.close()
		}

		// With nothing stored, the OS preference decides - in both directions.
		for (const scheme of ['dark', 'light']) {
			const fresh = await browser.newContext({ colorScheme: scheme })
			try {
				const page = await fresh.newPage()
				await openHome(page)
				expect(await page.evaluate(() => localStorage.getItem('theme'))).toBeNull()
				await expect(page.locator('html')).toHaveAttribute('data-theme', scheme)
			} finally {
				await fresh.close()
			}
		}
	})

	test('create form enforces the 100-character cap and ignores whitespace-only Enter submission', async ({ page }) => {
		await openHome(page)
		const createInput = page.getByPlaceholder('New board name...')
		await expect(createInput).toHaveAttribute('maxlength', '100')
		await createInput.fill('   ')
		await createInput.press('Enter')
		await expect(page).toHaveURL(/\/$/)
		await expect(createInput).toHaveValue('   ')
	})

	test('gallery inventory, version badges, descriptions, filter results, and empty state are exact', async ({ page }) => {
		await openHome(page)
		await expect(page.getByText('Each tile shows the compatible svelte-realtime version range for that demo.')).toBeVisible()
		// Counted by tile rather than by list child: the unfiltered catalog
		// interleaves section headings with the tiles.
		await expect(page.getByTestId('demos-list').locator('a[data-testid^="demos-tile-"]')).toHaveCount(DEMO_SLUGS.length)
		await expect(page.getByTestId('demos-filter')).toHaveAttribute('autocomplete', 'off')
		for (const slug of DEMO_SLUGS) {
			const tile = demoTile(page, slug)
			await expect(tile).toHaveAttribute('href', `/demos/${slug}`)
			await expect(tile.locator('[data-testid="tile-version"]')).toHaveText(VERSION_06_SLUGS.has(slug) ? '^0.6' : '^0.5')
			await expect(tile.locator('.font-semibold')).not.toHaveText('')
			await expect(tile.locator('[data-testid="tile-desc"]')).not.toHaveText('')
		}

		// A tile description is the entry path to its demo, so an API named
		// here that does not exist sends a visitor looking for something they
		// will never find - and worse, contradicts what the demo itself
		// teaches once they arrive. cluster-cron advertised
		// `live.configureCron({ leader })`; the export is the standalone
		// `configureCron`, which is what the demo's own wiring panel shows.
		const clusterCron = demoTile(page, 'cluster-cron').locator('[data-testid="tile-desc"]')
		await expect(clusterCron).toContainText('configureCron({ leader })')
		await expect(clusterCron).not.toContainText('live.configureCron')
		// ...and no other tile reintroduces the same non-existent name.
		const descriptions = await page.getByTestId('tile-desc')
			.evaluateAll((nodes) => nodes.map((node) => node.textContent ?? ''))
		expect(
			descriptions.filter((text) => text.includes('live.configureCron')),
			'a gallery description names an export that does not exist'
		).toEqual([])

		const filter = page.getByTestId('demos-filter')
		await filter.fill('CRDT')
		await expect(page.getByTestId('demos-filter-count')).toHaveText('2 / 34')
		await expect(page.getByTestId('demos-list').locator('a')).toHaveCount(2)
		await expect(demoTile(page, 'collab-editor')).toBeVisible()
		await expect(demoTile(page, 'kanban')).toBeVisible()

		await filter.fill('cron')
		await expect(page.getByTestId('demos-filter-count')).toHaveText('4 / 34')
		for (const slug of ['notifications', 'news', 'jobs', 'cluster-cron']) await expect(demoTile(page, slug)).toBeVisible()

		await filter.fill('no-such-realtime-demo')
		await expect(page.getByTestId('demos-filter-count')).toHaveText('0 / 34')
		await expect(page.getByTestId('demos-empty')).toHaveText('No demos match "no-such-realtime-demo".')
		await filter.fill('')
		await expect(page.getByTestId('demos-filter-count')).toHaveText('34 / 34')
	})

	test('the wide home aligns the boards and demo sections and labels its palette', async ({ page }) => {
		await page.setViewportSize({ width: 1600, height: 900 })
		await openHome(page)
		const boards = page.getByRole('region', { name: 'Boards' })
		const demos = page.getByRole('region', { name: 'Demos' })
		const [boardBox, demoBox] = await Promise.all([boards.boundingBox(), demos.boundingBox()])
		expect(boardBox.x).toBeCloseTo(demoBox.x, 0)
		expect(boardBox.width).toBeCloseTo(demoBox.width, 0)
		const introSize = section => section.locator('p').first().evaluate(el => getComputedStyle(el).fontSize)
		expect(await introSize(boards)).toBe(await introSize(demos))
		await expect(page.getByText('Default note color', { exact: true }).filter({ visible: true })).toBeVisible()
	})

	test('button/Enter board creation, live cards, presence sorting, leave cleanup, and card opening converge', async ({ browser }) => {
		test.setTimeout(120_000)
		const ctxA = await browser.newContext()
		const ctxObserver = await browser.newContext()
		const ctxJoiner = await browser.newContext()
		const a = await ctxA.newPage()
		const observer = await ctxObserver.newPage()
		let joiner
		const firstTitle = `Home first ${Date.now()}`
		const secondTitle = `Home second ${Date.now()}`
		try {
			await Promise.all([openHome(a), openHome(observer)])
			const firstPath = await createBoardFromHome(a, firstTitle, 'button')
			await expectBoardCard(observer, firstPath, firstTitle)
			await expectBoardPresence(observer, firstPath, 1)
			await navigateHome(a)
			await expectBoardPresence(observer, firstPath, 0)

			const secondPath = await createBoardFromHome(a, secondTitle, 'enter')
			await expectBoardCard(observer, secondPath, secondTitle)
			await expectBoardPresence(observer, secondPath, 1)
			await navigateHome(a)
			await expectBoardPresence(observer, secondPath, 0)

			await boardCard(a, firstPath).click()
			await a.waitForURL(firstPath)
			await expectBoardPresence(observer, firstPath, 1)
			// The presence badge updates live but the sort key is deliberately
			// settled (see the debounce in src/routes/+page.svelte) so rows do
			// not jump out from under an aiming cursor. Poll for the order
			// instead of reading it the instant the badge lands.
			await expect.poll(async () => {
				const ordered = await observer.locator('a.card[href^="/board/"]').evaluateAll((cards) => cards.map((card) => card.getAttribute('href')))
				return ordered.indexOf(firstPath) < ordered.indexOf(secondPath)
			}).toBe(true)

			joiner = await ctxJoiner.newPage()
			await joiner.goto(firstPath)
			await waitForWS(joiner)
			await expectBoardPresence(observer, firstPath, 2)
			await ctxJoiner.close()
			await expectBoardPresence(observer, firstPath, 1)
			await navigateHome(a)
			await expectBoardPresence(observer, firstPath, 0)

			await boardCard(observer, firstPath).click()
			await observer.waitForURL(firstPath)
			await expect(observer.locator('h1')).toHaveText(firstTitle)
		} finally {
			await Promise.allSettled([ctxA.close(), ctxObserver.close(), ctxJoiner.close()])
		}
	})

	test('board counts refused during an admission cooldown appear on the same connection afterwards', async ({ browser, page }) => {
		const visitorContext = await browser.newContext()
		try {
			const visitor = await visitorContext.newPage()
			await openHome(visitor)
			const path = await createBoardFromHome(visitor, `Home refused counts ${Date.now()}`)
			const refused = await refuseRpc(page, 'gallery/boardCounts', { retryAfter: 1500 })
			await openHome(page)
			await expectBoardPresence(page, path, 1)
			expect(refused.attempts).toBe(2)
			expect(refused.at[1] - refused.at[0]).toBeGreaterThanOrEqual(1500)
			expect(refused.connections).toBe(1)
		} finally {
			await visitorContext.close()
		}
	})

	test('the demos rail stays horizontal through the 640-1023 tablet band and fixes only at desktop width', async ({ page }) => {
		await page.setViewportSize({ width: 640, height: 900 })
		await page.goto('/demos/topk')
		await waitForWS(page)

		const layout = async () => page.evaluate(() => {
			const aside = document.querySelector('.demos-aside')
			const content = document.querySelector('.demos-content')
			const list = document.querySelector('.demos-list')
			return {
				asidePosition: getComputedStyle(aside).position,
				contentMarginLeft: getComputedStyle(content).marginLeft,
				listDirection: getComputedStyle(list).flexDirection
			}
		})

		// `sticky`, not `static`: below 1024 the strip is a single compact row
		// in normal flow, and demo pages run 1300-1800px tall, so it used to
		// scroll away after one screen and "hop to any other demo in one click"
		// meant scroll-to-top first. What this test is really about is that the
		// rail does not go `fixed` and does not reserve the 13rem column until
		// desktop - the margin below is that half, and it is unchanged.
		for (const width of [640, 768]) {
			await page.setViewportSize({ width, height: 900 })
			await expect.poll(layout).toEqual({
				asidePosition: 'sticky',
				contentMarginLeft: '0px',
				listDirection: 'row'
			})
		}

		// And it stays put: scroll a tall demo page and the switcher is still
		// on screen, which is the whole claim.
		await page.setViewportSize({ width: 640, height: 900 })
		await page.evaluate(() => window.scrollTo(0, 1200))
		await expect.poll(() => page.evaluate(() => {
			const box = document.querySelector('.demos-aside').getBoundingClientRect()
			return box.top >= 0 && box.top < window.innerHeight
		})).toBe(true)
		await page.evaluate(() => window.scrollTo(0, 0))

		await page.setViewportSize({ width: 1024, height: 900 })
		await expect.poll(layout).toEqual({
			asidePosition: 'fixed',
			contentMarginLeft: '208px',
			listDirection: 'column'
		})
	})

	test('home, switcher, and demo headings use the same catalog names and order', async ({ page }) => {
		await page.setViewportSize({ width: 1280, height: 900 })
		await openHome(page)
		const homeLabels = await page.getByTestId('demos-home-group').allTextContents()
		const homeTiles = await page.getByTestId('demos-list').locator('a[data-testid^="demos-tile-"]')
			.evaluateAll((links) => links.map((a) => [a.getAttribute('href'), a.querySelector('[data-testid="tile-title"]').textContent.trim()]))
		await page.goto('/demos/checkout')
		await waitForWS(page)

		const groups = page.getByTestId('demos-nav-group')
		expect(await groups.allTextContents()).toEqual(homeLabels)
		expect(homeLabels).toHaveLength(6)
		await expect(groups.first()).toBeVisible()

		// The full flattened order, read off the DOM, must equal the order the
		// home page tiles are declared in - which is the curated order.
		const entries = await page.getByTestId('demos-nav').locator('a[data-testid^="demos-nav-link-"]')
			.evaluateAll((links) => links.map((a) => [a.getAttribute('href'), a.textContent.trim()]))
		expect(entries).toEqual(homeTiles)
		expect(entries.map(([href]) => href.replace('/demos/', ''))).toEqual(DEMO_SLUGS)
		for (const slug of ['checkout', 'notifications', 'todos-rollback', 'collab-editor']) {
			const nav = page.getByTestId(`demos-nav-link-${slug}`)
			await nav.click()
			await expect(page.getByRole('heading', { level: 1 })).toHaveText((await nav.textContent()).trim())
		}
	})

	// Below 1024 the switcher is a horizontal strip several viewports wide with
	// no scrollbar. The only hint that more existed was whether a label happened
	// to be cut mid-word at the edge - an accident of viewport width against
	// label widths - so a phone visitor could read three items as the whole
	// catalog. Asserted as transitions, approached from the state that must
	// change: a pin that only read the resting state would pass against a strip
	// that never updates at all.
	test('the narrow switcher says which way it continues, and stops saying it at the end', async ({ page }) => {
		await page.setViewportSize({ width: 390, height: 844 })
		await page.goto('/demos/checkout')
		await waitForWS(page)

		const strip = page.getByTestId('demos-nav-list')
		// The attribute is the state machine; the MASK is the affordance a visitor
		// actually sees. Asserting only the attribute passes with every fade rule
		// deleted, which leaves the finding unfixed and the pin green - so each
		// state reads the computed mask too, and the masks must differ from each
		// other or 'which way it continues' is not being said at all.
		// Reading the computed mask proves a fade is painted; it does not say WHICH
		// edge carries it, and a fade on the wrong edge points a visitor away from
		// the content that continues. Swapping the two CSS rules would satisfy
		// 'a gradient exists' and 'the states differ' while telling every phone
		// visitor the opposite of the truth.
		//
		// So the mask is resolved to the EDGES it fades. The computed value is the
		// instruction the browser paints from - direction plus stop list - so this
		// reads the real thing rather than a marker beside it, short of sampling
		// pixels, which would need an image decoder this suite does not carry.
		const fadedEdges = () => strip.evaluate((el) => {
			const style = getComputedStyle(el)
			const mask = style.maskImage && style.maskImage !== 'none' ? style.maskImage : style.webkitMaskImage
			if (!mask || mask === 'none') return []
			const inner = /linear-gradient\((.*)\)/s.exec(mask)
			if (!inner) return []
			// Split on top-level commas only: colour functions carry their own.
			const parts = inner[1].split(/,(?![^(]*\))/).map((part) => part.trim())
			// Optimizers may serialize the same horizontal axis as a CSS angle.
			const direction = parts.shift()
			const rightward = direction === 'to right' || direction === '90deg'
			if (!rightward && !['to left', '270deg', '-90deg'].includes(direction)) return []
			const clear = (stop) => /transparent|rgba\([^)]*,\s*0\s*\)/.test(stop)
			const startEdge = rightward ? 'left' : 'right'
			const endEdge = rightward ? 'right' : 'left'
			const edges = []
			if (clear(parts[0])) edges.push(startEdge)
			if (clear(parts[parts.length - 1])) edges.push(endEdge)
			return edges.sort()
		})

		// At the start the content continues to the RIGHT, so that is the edge
		// that must fade - and the left edge, where there is nothing more, must
		// not.
		await expect(strip).toHaveAttribute('data-overflow', 'right')
		expect(await fadedEdges(), 'the fade must sit on the edge the content continues past').toEqual(['right'])

		// Scrolled into the middle: both edges have more behind them.
		await strip.evaluate((el) => { el.scrollLeft = Math.floor((el.scrollWidth - el.clientWidth) / 2) })
		await expect(strip).toHaveAttribute('data-overflow', 'both')
		expect(await fadedEdges(), 'with more in both directions both edges must fade').toEqual(['left', 'right'])

		// And at the very end the promise must move to the left, or a fade that
		// never moves is the same as no fade at all.
		await strip.evaluate((el) => { el.scrollLeft = el.scrollWidth })
		await expect(strip).toHaveAttribute('data-overflow', 'left')
		expect(await fadedEdges(), 'at the end the fade must point back the way it came').toEqual(['left'])

		// The rail does not scroll at desktop width, so it must claim no overflow
		// there rather than carrying a stale value across the breakpoint.
		await page.setViewportSize({ width: 1280, height: 900 })
		await expect(strip).toHaveAttribute('data-overflow', 'none')
		expect(await fadedEdges(), 'a strip that does not scroll must paint no fade at all').toEqual([])
	})

	test('every gallery tile navigates to its demo with the matching active switcher entry', async ({ page }) => {
		test.setTimeout(300_000)
		await openHome(page)
		for (const slug of DEMO_SLUGS) {
			await demoTile(page, slug).click()
			await page.waitForURL(`/demos/${slug}`, { timeout: 15_000 })
			await expect(page.getByTestId('demos-nav').locator('a[data-testid^="demos-nav-link-"]')).toHaveCount(DEMO_SLUGS.length)
			const activeLink = page.getByTestId(`demos-nav-link-${slug}`)
			await expect(activeLink).toHaveAttribute('aria-current', 'page')
			const heading = page.getByRole('heading', { level: 1 }).first()
			await expect(heading).toBeVisible({ timeout: 15_000 })
			const leadWord = (text) => text.trim().split(/[\s:]+/)[0].toLocaleLowerCase()
			expect(leadWord(await activeLink.innerText()), `${slug} switcher/H1 naming`).toBe(leadWord(await heading.innerText()))
			const explainer = page.locator('.demo-explainer')
			await expect(explainer).toHaveCount(1)
			await expect(explainer).toHaveCSS('font-size', '14px')
			await expectReadableText(explainer)
			await page.locator('.demos-home-link').click()
			await page.waitForURL(/\/$/)
		}
	})

	// The navbar end cluster used to outgrow its half and paint over the
	// wordmark through the 640-1023 band, and the two "online" figures on this
	// app - the navbar's global count and a board's own roster - both read as
	// bare counts. Pinned at the rung the finding names, measuring geometry
	// rather than class names: a cluster that fits is one row, and it does not
	// reach back across the wordmark.
	test('the navbar end cluster holds one row and keeps off the wordmark through the tablet band', async ({ page }) => {
		await openHome(page)
		for (const width of [640, 768, 1023]) {
			await page.setViewportSize({ width, height: 900 })
			const geometry = await page.evaluate(() => {
				const end = document.querySelector('.navbar-end')
				const brand = document.querySelector('.navbar-start a')
				// Vertical CENTRES, not tops: the cluster is items-center and its
				// children differ in height, so distinct tops are alignment
				// rather than wrapping. Centres agree on one row and separate
				// the moment anything stacks.
				const rows = new Set(
					[...end.children]
						.filter((el) => el.getBoundingClientRect().width > 0)
						.map((el) => {
							const box = el.getBoundingClientRect()
							return Math.round(box.top + box.height / 2)
						})
				)
				return {
					rows: rows.size,
					endLeft: Math.round(end.getBoundingClientRect().left),
					brandRight: Math.round(brand.getBoundingClientRect().right)
				}
			})
			expect(geometry.rows, `end cluster wraps at ${width}`).toBe(1)
			expect(geometry.endLeft, `end cluster overlaps the wordmark at ${width}`)
				.toBeGreaterThanOrEqual(geometry.brandRight)
		}
	})

	// The two counts name their own scope, so neither can be read as the other.
	test('the global online count says it is global, and a board count says it is the board', async ({ page }) => {
		await page.setViewportSize({ width: 1280, height: 900 })
		await openHome(page)
		// The navbar figure is global and carries the globe; it appears only
		// where there is room for it, so this asserts the wording when present
		// rather than requiring it at every width.
		const global = page.locator('.navbar-end').getByText(/\d+ online$/)
		if (await global.count() > 0) await expect(global.first()).toHaveText(/^\d+ online$/)

		const board = await createBoardFromHome(page, `scope-${Date.now()}`)
		await expect(page.getByText(/^\d+ on this board$/)).toHaveCount(1)
		expect(board).toBeTruthy()
	})

	test('primary controls meet the 44px floor on a coarse-pointer rung', async ({ browser }) => {
		const { context, page } = await openTouchPage(browser)
		try {
			await page.goto('/demos/alarms')
			await waitForWS(page)
			await expectTouchTarget(page.locator('.demos-link').first(), { minWidth: 0 })
			await expectTouchTarget(page.locator('.demos-home-link'), { minWidth: 0 })
		} finally {
			await context.close()
		}
	})
})
