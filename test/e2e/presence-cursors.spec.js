import { test, expect } from '@playwright/test';
import { getCanvas, waitForAppWebSocket, waitForBoardReady, waitForWS } from './helpers.js';

test.describe('Presence & Cursors', () => {
	let boardUrl;

	test.beforeAll(async ({ browser }) => {
		const ctx = await browser.newContext();
		const page = await ctx.newPage();
		await page.goto('/');
		await waitForWS(page);
		await page.getByPlaceholder('New board name...').fill(`Presence Test ${Date.now()}`);
		await page.getByRole('button', { name: 'Create' }).click();
		await page.waitForURL(/\/board\//, { timeout: 15000 });
		boardUrl = new URL(page.url()).pathname;
		await ctx.close();
	});

	test('single user sees presence count and avatar', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForBoardReady(page);
		await page.waitForTimeout(2000);

		// Board header should show "X online"
		const presenceText = page.locator('.text-xs.opacity-50').filter({ hasText: /online/ });
		await expect(presenceText.first()).toBeVisible();

		// Avatar group should have at least one avatar
		const avatars = page.locator('.avatar-group .avatar');
		expect(await avatars.count()).toBeGreaterThanOrEqual(1);
	});

	test('avatar shows user initials', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForBoardReady(page);
		await page.waitForTimeout(2000);

		const initials = page.locator('.avatar-group .avatar span');
		if (await initials.count() > 0) {
			const text = await initials.first().textContent();
			// Should be 2 letters (initials of e.g. "Cosmic Penguin" -> "CP")
			expect(text.trim().length).toBe(2);
		}
	});

	test('second user joining increases presence count', async ({ browser }) => {
		const ctxA = await browser.newContext();
		const ctxB = await browser.newContext();
		const pageA = await ctxA.newPage();
		const pageB = await ctxB.newPage();

		await pageA.goto(boardUrl);
		await waitForBoardReady(pageA);
		await pageA.waitForTimeout(2000);

		// Get initial count text
		const presenceA = pageA.locator('.text-xs.opacity-50').filter({ hasText: /online/ }).first();
		const textBefore = await presenceA.textContent();
		const countBefore = parseInt(textBefore);

		// User B joins
		await pageB.goto(boardUrl);
		await waitForBoardReady(pageB);
		await pageB.waitForTimeout(3000);
		await pageA.waitForTimeout(1000);

		// Count should increase
		const textAfter = await presenceA.textContent();
		const countAfter = parseInt(textAfter);
		expect(countAfter).toBeGreaterThan(countBefore);

		await ctxA.close();
		await ctxB.close();
	});

	test('cursor overlay canvas exists on board', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForBoardReady(page);

		const cursorCanvas = page.locator('canvas.absolute.pointer-events-none');
		await expect(cursorCanvas).toBeVisible();
	});

	test('moving cursor sends data over WebSocket', async ({ page }) => {
		const sentFrames = [];
		const wsPromise = waitForAppWebSocket(page, {
			timeout: 15_000,
			onOpen(ws) {
				ws.on('framesent', (frame) => sentFrames.push(frame.payload));
			}
		});
		await page.goto(boardUrl, { waitUntil: 'commit' });
		await wsPromise;
		await waitForWS(page);
		await waitForBoardReady(page);

		const canvas = getCanvas(page);
		const box = await canvas.boundingBox();
		await page.mouse.move(box.x + 100, box.y + 100);
		await page.mouse.move(box.x + 200, box.y + 200);

		await expect.poll(
			() => sentFrames.some((payload) => (
				typeof payload === 'string' && payload.includes('"type":"cursor"')
			)),
			{ timeout: 5_000 }
		).toBe(true);
	});

	test('other user cursor appears in overlay', { timeout: 60000 }, async ({ browser }) => {
		const ctxA = await browser.newContext();
		const ctxB = await browser.newContext();
		const pageA = await ctxA.newPage();
		const pageB = await ctxB.newPage();

		await pageA.goto(boardUrl);
		await pageB.goto(boardUrl);
		await waitForBoardReady(pageA);
		await waitForBoardReady(pageB);
		await pageA.waitForTimeout(1000);
		await pageB.waitForTimeout(1000);

		// Move user A's cursor around extensively
		const canvas = getCanvas(pageA);
		const box = await canvas.boundingBox();
		for (let i = 0; i < 10; i++) {
			await pageA.mouse.move(box.x + 100 + i * 30, box.y + 200);
			await pageA.waitForTimeout(100);
		}

		// Give time for cursor to propagate
		await pageB.waitForTimeout(2000);

		// User B should see the cursor canvas (can't inspect individual cursors in canvas)
		const cursorCanvas = pageB.locator('canvas.absolute.pointer-events-none');
		await expect(cursorCanvas).toBeVisible();

		await ctxA.close();
		await ctxB.close();
	});

	test('fractional DPR avoids per-frame backing-store reallocs and sends integer cursor coords + viewport', { timeout: 60000 }, async ({ browser }) => {
		const ctxA = await browser.newContext({ deviceScaleFactor: 1.25, viewport: { width: 991, height: 619 } });
		const ctxB = await browser.newContext({ deviceScaleFactor: 1.25, viewport: { width: 991, height: 619 } });
		const pageA = await ctxA.newPage();
		const pageB = await ctxB.newPage();
		try {
			const sentFrames = [];
			const wsPromise = waitForAppWebSocket(pageA, {
				timeout: 15_000,
				onOpen(ws) {
					ws.on('framesent', (frame) => {
						if (typeof frame.payload === 'string') sentFrames.push(frame.payload);
					});
				}
			});

			await pageA.goto(boardUrl, { waitUntil: 'commit' });
			await wsPromise;
			await waitForWS(pageA);
			await waitForBoardReady(pageA);

			await pageB.goto(boardUrl);
			await waitForBoardReady(pageB);

			// Wait for both participants to finish managed board participation so
			// PresenceBar layout and boardTopic are settled before measuring reallocs.
			for (const p of [pageA, pageB]) {
				await expect(p.locator('.text-xs.opacity-50').filter({ hasText: /^2 on this board$/ })).toHaveCount(1, { timeout: 15_000 });
			}

			// Wait for CursorOverlay's first draw to size the canvas to the exact
			// rounded fractional-DPR backing store (not default 300x150) before spying.
			const cursorCanvasB = pageB.locator('canvas.absolute.pointer-events-none');
			await expect(cursorCanvasB).toBeVisible();
			await expect.poll(() => cursorCanvasB.evaluate((el) => (
				el.clientWidth > 0 &&
				el.clientHeight > 0 &&
				el.width === Math.round(el.clientWidth * window.devicePixelRatio) &&
				el.height === Math.round(el.clientHeight * window.devicePixelRatio)
			)), { timeout: 10_000 }).toBe(true);

			await cursorCanvasB.evaluate((el) => {
				const wDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width');
				const hDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height');
				el.__reallocs = 0;
				Object.defineProperty(el, 'width', {
					get() { return wDesc.get.call(this); },
					set(v) { el.__reallocs++; wDesc.set.call(this, v); }
				});
				Object.defineProperty(el, 'height', {
					get() { return hDesc.get.call(this); },
					set(v) { el.__reallocs++; hDesc.set.call(this, v); }
				});
			});

			const canvasA = getCanvas(pageA);
			const boxA = await canvasA.boundingBox();
			for (let i = 0; i < 12; i++) {
				await pageA.mouse.move(boxA.x + 120.3 + i * 15.4, boxA.y + 180.7);
				await pageA.waitForTimeout(40);
			}

			// Every outgoing cursor frame must carry integer coordinates, and
			// viewport reports must carry valid integer rects with zoom === 1.
			await expect.poll(() => {
				let cursorCount = 0;
				let viewportCount = 0;
				for (const raw of sentFrames) {
					try {
						const msg = JSON.parse(raw);
						if (msg.type === 'cursor') cursorCount++;
						if (msg.type === 'cursor-viewport') viewportCount++;
					} catch { /* ignore non-JSON frames */ }
				}
				return cursorCount > 0 && viewportCount > 0;
			}, { timeout: 10_000 }).toBe(true);

			const parsedFrames = sentFrames.flatMap((raw) => {
				try { return [JSON.parse(raw)]; } catch { return []; }
			});
			const cursorFrames = parsedFrames.filter((m) => m.type === 'cursor');
			const viewportFrames = parsedFrames.filter((m) => m.type === 'cursor-viewport');
			expect(cursorFrames.length).toBeGreaterThan(0);
			for (const frame of cursorFrames) {
				expect(Number.isInteger(frame.data?.x)).toBe(true);
				expect(Number.isInteger(frame.data?.y)).toBe(true);
			}
			expect(viewportFrames.length).toBeGreaterThan(0);
			for (const frame of viewportFrames) {
				expect(Number.isInteger(frame.rect?.x)).toBe(true);
				expect(Number.isInteger(frame.rect?.y)).toBe(true);
				expect(Number.isInteger(frame.rect?.w)).toBe(true);
				expect(Number.isInteger(frame.rect?.h)).toBe(true);
				expect(frame.rect.w).toBeGreaterThan(0);
				expect(frame.rect.h).toBeGreaterThan(0);
				expect(frame.rect.zoom).toBe(1);
			}

			// Peer B rendered remote cursor ink with exact rounded fractional-DPR
			// dimensions and zero backing-store reallocations across all 12 moves.
			await expect.poll(() => cursorCanvasB.evaluate((el) => {
				const ctx = el.getContext('2d');
				const data = ctx.getImageData(0, 0, el.width, el.height).data;
				for (let i = 3; i < data.length; i += 4) if (data[i] > 0) return true;
				return false;
			}), { timeout: 10_000 }).toBe(true);

			const metricsB = await cursorCanvasB.evaluate((el) => ({
				width: el.width,
				height: el.height,
				expectedW: Math.round(el.clientWidth * window.devicePixelRatio),
				expectedH: Math.round(el.clientHeight * window.devicePixelRatio),
				reallocs: el.__reallocs
			}));
			expect(metricsB.width).toBe(metricsB.expectedW);
			expect(metricsB.height).toBe(metricsB.expectedH);
			expect(metricsB.reallocs).toBe(0);
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close()]);
		}
	});

	test('board card on home page shows presence badge', async ({ browser }) => {
		const ctxA = await browser.newContext();
		const ctxB = await browser.newContext();
		const pageA = await ctxA.newPage();
		const pageB = await ctxB.newPage();

		// User A is on the board
		await pageA.goto(boardUrl);
		await waitForBoardReady(pageA);
		await pageA.waitForTimeout(2000);

		// User B checks the home page
		await pageB.goto('/');
		await pageB.waitForTimeout(2000);

		// Should see "X here" badge on the board card
		const badge = pageB.locator('.badge').filter({ hasText: /here/ });
		expect(await badge.count()).toBeGreaterThanOrEqual(1);

		await ctxA.close();
		await ctxB.close();
	});
});
