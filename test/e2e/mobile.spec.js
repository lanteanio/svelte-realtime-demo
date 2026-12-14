import { devices, expect, test } from '@playwright/test';
import { getNotes, waitForBoardReady, waitForWS } from './helpers.js';

const { defaultBrowserType: _ignored, isMobile: _isMobile, ...iphoneProfile } = devices['iPhone 13'];
// Playwright Firefox rejects isMobile: true in browser.newContext().
test.use({
	...iphoneProfile,
	isMobile: async ({ browserName }, use) => {
		await use(browserName !== 'firefox');
	}
});

async function openTouchBoard(page, name) {
	await page.goto('/');
	await waitForWS(page);
	await page.getByPlaceholder('New board name...').fill(`${name} ${Date.now()}`);
	await page.getByRole('button', { name: 'Create', exact: true }).tap();
	await page.waitForURL(/\/board\//, { timeout: 15_000 });
	await waitForBoardReady(page);
}

async function createTouchNote(page) {
	const canvas = await page.getByTestId('board-canvas').boundingBox();
	if (!canvas) throw new Error('Canvas not found');
	const x = canvas.x + 100;
	const y = canvas.y + 110;
	await page.touchscreen.tap(x, y);
	await page.touchscreen.tap(x, y);
	const draft = page.getByRole('form', { name: 'New note draft' });
	const text = draft.getByRole('textbox', { name: 'New note text' });
	await expect(text).toBeFocused();
	await text.fill('Written by touch');
	await draft.getByRole('button', { name: 'Save note' }).tap();
	await expect(draft).toHaveCount(0);
	const notes = getNotes(page);
	await expect(notes).toHaveCount(1);
	await expect(notes.getByText('Written by touch', { exact: true })).toBeVisible();
	return notes;
}

async function createTouchNoteViaButton(page) {
	await page.getByTestId('board-add-note').tap();
	const draft = page.getByRole('form', { name: 'New note draft' });
	const text = draft.getByRole('textbox', { name: 'New note text' });
	await expect(text).toBeFocused();
	await text.fill('Written by touch');
	await draft.getByRole('button', { name: 'Save note' }).tap();
	await expect(draft).toHaveCount(0);
	const notes = getNotes(page);
	await expect(notes).toHaveCount(1);
	await expect(notes.getByText('Written by touch', { exact: true })).toBeVisible();
	return notes;
}

test.describe('Mobile Touch', () => {
	test('can create a board and navigate to it', async ({ page }) => {
		await openTouchBoard(page, 'Mobile');
		await expect(page.getByRole('heading', { name: /^Mobile /, level: 1 })).toBeVisible();
	});

	test('navbar hides "Demo" on narrow phones and shows it at 420px without overlap', async ({ page }) => {
		await page.goto('/');
		await waitForWS(page);
		const brand = page.locator('.navbar-start a[href="/"]');
		const logo = brand.locator('img');
		const shortLabel = brand.locator('.sm\\:hidden', { hasText: 'Demo' });
		const connectionButton = page.locator('.navbar-end button[aria-label^="Connection status:"]');
		const connectionIcon = connectionButton.locator('svg');

		await expect(brand).toHaveAttribute('aria-label', 'Svelte Realtime Demo');
		// Use a real max-width name from the catalog so navbar-end hits its
		// full max-w-24 cap deterministically rather than depending on luck.
		await page.getByTestId('visitor-name').evaluate((el) => { el.textContent = 'Wobbly Platypus'; });

		for (const width of [360, 390, 393, 419]) {
			await page.setViewportSize({ width, height: 844 });
			await expect(shortLabel).toBeHidden();
			const logoBox = await logo.boundingBox();
			const statusBox = await connectionButton.boundingBox();
			const iconBox = await connectionIcon.boundingBox();
			expect(logoBox && statusBox && iconBox, `missing navbar geometry at ${width}px`).toBeTruthy();
			const logoRight = logoBox.x + logoBox.width;
			expect(statusBox.x, `connection button overlaps logo at ${width}px`).toBeGreaterThanOrEqual(logoRight);
			expect(iconBox.x - logoRight, `connection icon too close to logo at ${width}px`).toBeGreaterThanOrEqual(12);
		}

		await page.setViewportSize({ width: 420, height: 844 });
		await expect(shortLabel).toBeVisible();
		const labelBox = await shortLabel.boundingBox();
		const statusBox = await connectionButton.boundingBox();
		const iconBox = await connectionIcon.boundingBox();
		expect(labelBox && statusBox && iconBox, 'missing navbar geometry at 420px').toBeTruthy();
		const labelRight = labelBox.x + labelBox.width;
		expect(statusBox.x, 'connection button overlaps Demo label at 420px').toBeGreaterThanOrEqual(labelRight);
		expect(iconBox.x - labelRight, 'connection icon too close to Demo label at 420px').toBeGreaterThanOrEqual(12);
	});

	test('can create a note with double-tap', async ({ page, browserName }) => {
		test.skip(browserName !== 'chromium', 'Playwright touchscreen.tap() does not synthesize dblclick in Firefox or WebKit');
		await openTouchBoard(page, 'Touch');
		await createTouchNote(page);
	});

	test('can drag a note with touch', async ({ page, browserName }) => {
		test.skip(browserName !== 'chromium', 'Synthetic touch drag uses Chromium CDP Input.dispatchTouchEvent; Firefox and WebKit have no CDP touch stream');
		await openTouchBoard(page, 'Drag');
		const note = await createTouchNote(page);
		const box = await note.boundingBox();
		if (!box) throw new Error('Note not found');
		const left = () => note.evaluate((element) => Number.parseFloat(element.style.left));
		const before = await left();
		const x = box.x + 24;
		const y = box.y + 24;

		// Chromium creates an active pointer from touch input, so the note can capture it.
		const touch = await page.context().newCDPSession(page);
		try {
			await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
			for (let offset = 10; offset <= 100; offset += 10) {
				await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + offset, y }] });
			}
			await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		} finally {
			await touch.detach();
		}
		await expect.poll(left).toBeGreaterThanOrEqual(before + 90);
	});

	test('note controls are visible on mobile without hover', async ({ page }) => {
		await openTouchBoard(page, 'Controls');
		const note = await createTouchNoteViaButton(page);
		await expect(note.getByRole('button', { name: 'Delete note' })).toBeVisible();
	});

	test('can delete a note on mobile', async ({ page }) => {
		await openTouchBoard(page, 'Delete');
		const note = await createTouchNoteViaButton(page);
		await note.getByRole('button', { name: 'Delete note' }).tap();
		await expect(note).toHaveCount(0);
	});
});
