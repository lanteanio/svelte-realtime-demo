import { devices, expect, test } from '@playwright/test';
import { getNotes, waitForBoardReady, waitForWS } from './helpers.js';

test.use({ ...devices['iPhone 13'] });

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

test.describe('Mobile Touch', () => {
	test('can create a board and navigate to it', async ({ page }) => {
		await openTouchBoard(page, 'Mobile');
		await expect(page.getByRole('heading', { name: /^Mobile /, level: 1 })).toBeVisible();
	});

	test('navbar shows "Demo" on mobile width', async ({ page }) => {
		await page.goto('/');
		await expect(page.locator('.sm\\:hidden', { hasText: 'Demo' })).toBeVisible();
	});

	test('can create a note with double-tap', async ({ page }) => {
		await openTouchBoard(page, 'Touch');
		await createTouchNote(page);
	});

	test('can drag a note with touch', async ({ page }) => {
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
		const note = await createTouchNote(page);
		await expect(note.getByRole('button', { name: 'Delete note' })).toBeVisible();
	});

	test('can delete a note on mobile', async ({ page }) => {
		await openTouchBoard(page, 'Delete');
		const note = await createTouchNote(page);
		await note.getByRole('button', { name: 'Delete note' }).tap();
		await expect(note).toHaveCount(0);
	});
});
