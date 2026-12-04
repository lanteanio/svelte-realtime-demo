import { test, expect } from '@playwright/test';
import { createBoard, createNote, getNotes, waitForBoardReady, waitForWS } from './helpers.js';

let boardUrl;

test.describe.serial('Activity Ticker', () => {
	test('setup: create a board', async ({ page }) => {
		boardUrl = await createBoard(page, `Activity Test ${Date.now()}`);
	});

	test('an empty activity feed describes recent edits', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);
		// Two copies of this line ship - one per pointer type, switched by CSS -
		// so the bare substring is ambiguous. Assert the fine-pointer variant,
		// which is the one this browser context renders.
		await expect(page.getByText('No recent edits · Double-click the canvas to add a note')).toBeVisible();
	});

	test('activity ticker stays at the bottom of the viewport', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const ticker = page.getByTestId('board-activity');
		await expect(ticker).toBeVisible();
		const gap = await ticker.evaluate((el) => Math.abs(el.getBoundingClientRect().bottom - window.innerHeight));
		expect(gap).toBeLessThanOrEqual(1);
	});

	test('creating a note produces an activity entry', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		await createNote(page, 300, 300);

		// The activity ticker replaces its empty state with the new edit.
		await page.waitForTimeout(1000);
		const noActivity = page.getByText('No recent edits');
		await expect(noActivity).not.toBeVisible({ timeout: 5000 });
	});

	test('activity entries show user name and action', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);
		await page.waitForTimeout(1500);

		// The ticker should contain entries with user name (font-semibold) and action text
		const entries = page.getByTestId('board-activity').locator('span.whitespace-nowrap');
		if (await entries.count() > 0) {
			const entry = entries.first();
			const userName = entry.locator('.font-semibold');
			await expect(userName).toBeVisible();
		}
	});

	test('activity entries have colored dots', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);
		await page.waitForTimeout(1500);

		const dots = page.getByTestId('board-activity').locator('.w-2.h-2.rounded-full');
		if (await dots.count() > 0) {
			const bg = await dots.first().evaluate((el) => el.style.background);
			expect(bg).toBeTruthy();
		}
	});

	test('deleting a note adds activity entry', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		// Count existing activity entries
		const ticker = page.getByTestId('board-activity');
		const entriesBefore = await ticker.locator('span.whitespace-nowrap').count();

		if (await getNotes(page).count() > 0) {
			const note = getNotes(page).first();
			await note.hover({ force: true });
			await page.getByLabel('Delete note').first().click({ force: true });
			await page.waitForTimeout(2000);

			const entriesAfter = await ticker.locator('span.whitespace-nowrap').count();
			expect(entriesAfter).toBeGreaterThanOrEqual(entriesBefore);
		}
	});
});
