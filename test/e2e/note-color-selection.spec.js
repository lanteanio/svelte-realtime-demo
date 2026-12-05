import { test, expect } from '@playwright/test';
import { createBoard, createNote, getNotes, waitForBoardReady, waitForWS } from './helpers.js';

const colors = (page) => page.getByRole('button', { name: /^Set default note color:/ });
const storedColor = (page) => page.evaluate(() => localStorage.getItem('noteColor'));

test.describe('Default Note Color Selection', () => {
	test('navbar shows 6 color circles', async ({ page }) => {
		await page.goto('/');
		await expect(colors(page)).toHaveCount(6);
	});

	test('yellow is selected by default', async ({ page }) => {
		await page.goto('/');
		await expect(page.getByRole('button', { name: 'Set default note color: yellow' })).toHaveAttribute('aria-pressed', 'true');
	});

	test('clicking a different color updates localStorage', async ({ page }) => {
		await page.goto('/');
		await waitForWS(page);
		const blue = page.getByRole('button', { name: 'Set default note color: blue' });
		await blue.click();
		await expect(blue).toHaveAttribute('aria-pressed', 'true');
		await expect.poll(() => storedColor(page)).toBe('#bfdbfe');
	});

	test('new note uses selected default color', async ({ page }) => {
		await createBoard(page, `Color Default ${Date.now()}`);
		await waitForBoardReady(page);

		const green = page.getByRole('button', { name: 'Set default note color: green' });
		await green.click();
		await expect(green).toHaveAttribute('aria-pressed', 'true');
		await expect.poll(() => storedColor(page)).toBe('#bbf7d0');
		await createNote(page, 300, 300, 'Green note');

		// The note should have green background
		const note = getNotes(page).first();
		const bg = await note.evaluate((el) => el.style.background);
		expect(bg).toMatch(/bbf7d0|rgb\(187,\s*247,\s*208\)/);
	});

	test('color selection persists via localStorage', async ({ page }) => {
		await page.goto('/');
		await waitForWS(page);
		const pink = page.getByRole('button', { name: 'Set default note color: pink' });
		await pink.click();
		await expect.poll(() => storedColor(page)).toBe('#fbcfe8');
		await page.reload();
		await expect(pink).toHaveAttribute('aria-pressed', 'true');
	});
});
