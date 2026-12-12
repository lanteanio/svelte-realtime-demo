import { test, expect } from '@playwright/test';
import { createBoard, createNote, getCanvas, getNotes, waitForBoardReady, waitForWS } from './helpers.js';

let boardUrl;

test.describe.serial('Note Operations', () => {
	test('setup: create a board', async ({ page }) => {
		boardUrl = await createBoard(page, `Notes Ops ${Date.now()}`);
	});

	test('double-click creates a note at cursor position', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);
		await createNote(page, 200, 200);
		expect(await getNotes(page).count()).toBe(1);
	});

	test('a saved note shows its text after returning', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);
		await expect(getNotes(page).first().locator('p')).toHaveText('Note');
	});

	test('note shows creator name', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);
		// The creator_name is shown in a small footer text
		const footer = getNotes(page).first().locator('span.truncate');
		await expect(footer.first()).toBeVisible();
		const text = await footer.first().textContent();
		expect(text.trim().length).toBeGreaterThan(0);
	});

	test('double-click note opens textarea for editing', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const note = getNotes(page).first();
		await note.dblclick({ force: true });
		await expect(page.locator('textarea')).toBeVisible();
	});

	test('typing in textarea and blurring saves content', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const note = getNotes(page).first();
		await note.dblclick({ force: true });
		const textarea = page.locator('textarea');
		await textarea.fill('Edited content!');
		await textarea.blur();
		await page.waitForTimeout(1000);

		await expect(page.getByText('Edited content!')).toBeVisible();
	});

	test('Escape restores the note text and focus', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const note = getNotes(page).first();
		const original = await note.locator('p').textContent();
		await note.dblclick({ force: true });
		const textarea = page.locator('textarea');
		await expect(textarea).toBeVisible();
		await textarea.fill('Cancel this edit');
		await textarea.press('Escape');
		await expect(textarea).not.toBeVisible();
		await expect(note.locator('p')).toHaveText(original);
		await expect(note).toBeFocused();
	});

	test('delete and color controls stay visible below the note text without hovering', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const note = getNotes(page).first();
		const text = await note.locator('p').boundingBox();
		expect(text.height).toBeGreaterThan(0);
		for (const name of ['Delete note', 'Pick color']) {
			const control = note.getByRole('button', { name });
			await expect(control).toBeVisible();
			expect(await control.evaluate(el => el.checkVisibility({ opacityProperty: true })), name).toBe(true);
			const box = await control.boundingBox();
			expect(box.y, name + ' overlaps the note text').toBeGreaterThanOrEqual(text.y + text.height);
		}
	});

	test('color picker opens and changes note color', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const note = getNotes(page).first();
		await note.hover({ force: true });
		await page.getByLabel('Pick color').click({ force: true });
		await page.waitForTimeout(300);

		// Color picker row should appear with 6 color buttons
		const colorButtons = page.getByLabel(/Set color to #/);
		expect(await colorButtons.count()).toBe(6);

		// Click green (#bbf7d0)
		await page.getByLabel('Set color to #bbf7d0').click();
		await page.waitForTimeout(1000);

		// Note background should have changed
		const bg = await note.evaluate((el) => el.style.background);
		expect(bg).toMatch(/bbf7d0|rgb\(187,\s*247,\s*208\)/);
	});

	test('drag note to a new position', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const note = getNotes(page).first();
		const box = await note.boundingBox();
		const startX = box.x + box.width / 2;
		const startY = box.y + box.height / 2;

		// Get initial position
		const initialLeft = await note.evaluate((el) => parseInt(el.style.left));

		// Drag 150px right and 100px down
		await page.mouse.move(startX, startY);
		await page.mouse.down();
		await page.mouse.move(startX + 150, startY + 100, { steps: 10 });
		await page.mouse.up();
		await page.waitForTimeout(1000);

		// Position should have changed
		const newLeft = await note.evaluate((el) => parseInt(el.style.left));
		expect(newLeft).not.toBe(initialLeft);
	});

	test('clicking a note brings it to front (z-order)', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		// Create a second note
		await createNote(page, 40, 40);
		expect(await getNotes(page).count()).toBe(2);

		// Click the first note - it should get a higher z-index
		const firstNote = getNotes(page).first();
		const secondZ = await getNotes(page).nth(1).evaluate((el) => Number(el.style.zIndex));
		await firstNote.click();
		await expect.poll(() => firstNote.evaluate((el) => Number(el.style.zIndex))).toBeGreaterThan(secondZ);
	});

	test('delete a note', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const countBefore = await getNotes(page).count();
		const note = getNotes(page).first();
		await note.hover({ force: true });
		await page.getByLabel('Delete note').first().click({ force: true });
		await page.waitForTimeout(1500);

		const countAfter = await getNotes(page).count();
		expect(countAfter).toBe(countBefore - 1);
	});

	test('notes persist after page refresh', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const countBefore = await getNotes(page).count();

		await page.reload();
		// A reload is a full navigation and can leave the client bundle dead
		// exactly as a goto can, so it needs the same gate. waitForBoardReady is
		// not that gate: both of its waits swallow their own timeouts, so it
		// returns just as happily against a page that never booted.
		await waitForWS(page);
		await waitForBoardReady(page);

		const countAfter = await getNotes(page).count();
		expect(countAfter).toBe(countBefore);
	});
});
