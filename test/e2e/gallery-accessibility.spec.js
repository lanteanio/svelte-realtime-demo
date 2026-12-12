import { expect, test } from '@playwright/test'
import { freshTableId, joinById } from './lobbies-helpers.js'
import { contrastOfComputed, expectReadableText, waitForWS } from './helpers.js'

for (const theme of ['light', 'dark']) {
	test('secondary text keeps its contrast in the ' + theme + ' theme', async ({ page }) => {
		await page.setViewportSize({ width: 1280, height: 900 })
		await page.addInitScript(value => localStorage.setItem('theme', value), theme)
		await page.goto('/')
		await waitForWS(page)
		await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
		await expectReadableText(page.getByTestId('demos-filter-count'))
		await expectReadableText(page.getByTestId('tile-desc').first())

		await page.goto('/demos/todos-rollback')
		await waitForWS(page)
		await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
		await expectReadableText(page.getByTestId('demos-nav-group').first())
		await expectReadableText(page.locator('label strong').filter({ hasText: 'Force fail' }))
		await expectReadableText(page.getByTestId('tr-mechanism-note'))

		await page.goto('/demos/kanban')
		await waitForWS(page)
		await expectReadableText(page.locator('header p').filter({ hasText: 'Editing as' }))
		await page.goto('/demos/privacy')
		await waitForWS(page)
		await expectReadableText(page.locator('p').filter({ hasText: 'Submitting as' }))
	})
}

test('a keyboard visitor can skip the navigation on the current demo', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 })
	await page.goto('/demos/alarms')
	await waitForWS(page)
	const timeOrigin = await page.evaluate(() => performance.timeOrigin)
	for (const [slug, control] of [['checkout', 'checkout-retry'], ['effect', 'place-product']]) {
		await page.getByTestId('demos-nav-link-' + slug).click()
		await expect(page).toHaveURL(new RegExp('/demos/' + slug + '$'))
		expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin)
		const skip = page.getByRole('link', { name: 'Skip to demo content' })
		await skip.focus()
		await expect(skip).toBeInViewport()
		await page.keyboard.press('Tab')
		await expect(page.locator('.demos-home-link')).toBeFocused()
		await page.keyboard.press('Shift+Tab')
		await expect(skip).toBeFocused()
		await page.keyboard.press('Enter')
		await expect(page.getByRole('main')).toBeFocused()
		await page.keyboard.press('Tab')
		await expect(page.getByTestId(control)).toBeFocused()
		await expect(page.getByTestId(control)).toBeInViewport()
	}
})

test('demo reveal actions and reactions honor reduced motion', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 640 })
	await page.emulateMedia({ reducedMotion: 'reduce' })
	await page.addInitScript(() => {
		const scroll = Element.prototype.scrollIntoView
		Element.prototype.scrollIntoView = function (options) {
			if (typeof options === 'object') this.setAttribute('data-scroll-behavior', options.behavior ?? 'auto')
			return scroll.call(this, options)
		}
	})
	await page.goto('/demos/effect')
	await waitForWS(page)
	await page.getByTestId('place-submit').click()
	await page.getByTestId('receipt-jump').click()
	await expect(page.getByTestId('columns')).toHaveAttribute('data-scroll-behavior', 'auto')
	await expect(page.getByTestId('columns')).toBeInViewport()

	await page.goto('/demos/lobbies')
	await waitForWS(page)
	await joinById(page, freshTableId())
	await expect(page.getByTestId('lob-table')).toHaveAttribute('data-scroll-behavior', 'auto')
	await expect(page.getByTestId('lob-table')).toBeInViewport()

	await page.goto('/demos/multiplayer')
	await waitForWS(page)
	await expect(page.getByRole('group', { name: 'Shared canvas' })).toBeVisible()
	await page.getByTestId('mp-react-heart').click()
	const reaction = page.getByTestId('mp-reaction').last()
	await expect(reaction).toBeVisible()
	await expect(reaction).toHaveCSS('animation-name', 'none')
})

test('phone chat preserves readable names, long messages, and composer actions', async ({ browser, page }) => {
	await page.setViewportSize({ width: 320, height: 844 })
	await page.goto('/demos/chat/general')
	await waitForWS(page)
	const peer = await browser.newPage()
	try {
		await peer.goto(new URL('/demos/chat/general', page.url()).href)
		await waitForWS(peer)
		const badge = page.getByRole('heading', { name: 'Online' }).locator('..').locator('li.badge').first()
		await expect(badge).toBeVisible()
		const { color, backgroundColor } = await badge.evaluate(el => {
			const style = getComputedStyle(el)
			return { color: style.color, backgroundColor: style.backgroundColor }
		})
		expect(contrastOfComputed(color, backgroundColor)).toBeGreaterThanOrEqual(4.5)

		const text = 'https://example.test/' + 'a'.repeat(470)
		const field = page.getByRole('textbox', { name: 'Message' })
		await field.fill(text)
		expect((await field.boundingBox()).width).toBeGreaterThanOrEqual(240)
		for (const id of ['message-input', 'send-button', 'retry-five-button']) {
			const box = await page.getByTestId(id).boundingBox()
			expect(box.x).toBeGreaterThanOrEqual(0)
			expect(box.x + box.width).toBeLessThanOrEqual(320)
		}
		await field.press('Enter')
		const message = page.getByTestId('messages').getByText(text, { exact: true })
		await expect(message).toBeVisible()
		expect(await message.evaluate(el => {
			const bounds = el.closest('li').getBoundingClientRect()
			const range = document.createRange()
			range.selectNodeContents(el)
			return [...range.getClientRects()].every(rect => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1)
		})).toBe(true)
	} finally { await peer.close() }
})

test('phone visitors can read their full name and change their default note color', async ({ page }) => {
	await page.setViewportSize({ width: 375, height: 812 })
	await page.goto('/demos/chat/general')
	await waitForWS(page)
	const name = page.getByTestId('navbar-identity').locator('span')
	await expect(name).toHaveText(/\S+\s+\S+/)
	expect(await name.evaluate(el => {
		const range = document.createRange()
		range.selectNodeContents(el)
		return [...range.getClientRects()].every(rect => rect.left >= 0 && rect.right <= window.innerWidth)
	})).toBe(true)
	await page.getByLabel('Default note color', { exact: true }).click()
	const swatches = page.getByRole('button', { name: /^Set default note color: / })
	await expect(swatches).toHaveCount(6)
	for (const width of [375, 320]) {
		await page.setViewportSize({ width, height: 812 })
		for (const swatch of await swatches.all()) {
			await swatch.click()
			await expect(swatch).toHaveAttribute('aria-pressed', 'true')
		}
	}
})

test('a backgrounded chat tab labels possible delays and receives chat on return', async ({ browser, page }) => {
	await page.goto('/demos/chat/general')
	await waitForWS(page)
	const peer = await browser.newPage()
	try {
		await peer.goto(new URL('/demos/chat/general', page.url()).href)
		await waitForWS(peer)
		const visibility = hidden => page.evaluate(hidden => {
			Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
			Object.defineProperty(document, 'visibilityState', { value: hidden ? 'hidden' : 'visible', configurable: true })
			document.dispatchEvent(new Event('visibilitychange'))
		}, hidden)
		const status = page.getByTestId('background-update-status')
		await visibility(true)
		await expect(status).toContainText('Live updates may be delayed')
		const message = `background-check-${Date.now()}`
		await peer.getByTestId('message-input').fill(message)
		await peer.getByTestId('send-button').click()
		await expect(peer.getByTestId('messages')).toContainText(message)
		await visibility(false)
		await expect(status).toHaveCount(0)
		await expect(page.getByTestId('messages')).toContainText(message)
	} finally { await peer.close() }
})
