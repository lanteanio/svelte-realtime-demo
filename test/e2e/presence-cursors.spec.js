import { test, expect } from '@playwright/test';
import { getCanvas, waitForAppWebSocket, waitForBoardReady, waitForWS } from './helpers.js';
import { expectOnline, openBoard } from './board-helpers.js';
import { expectBoardPresence, openHome } from './home-helpers.js';

const clientEntry = import.meta.resolve('svelte-adapter-uws/client');
const { parseBinaryFrame, WIRE_BINARY_TAG } = await import(new URL('./runtime/wire.js', clientEntry).href);
const { CURSOR_MOVE_INGRESS_KIND, CURSOR_MOVE_SCHEMA_VERSION } = await import(new URL('./runtime/handler/cursor-ingress.js', clientEntry).href);

/**
 * Observe outgoing cursor frames (JSON `type: "cursor"` or bound `0x03`
 * `cursor.move:1` binary ingress frames). Reads raw IEEE-754 float64 coords
 * without discarding non-finite values so corrupt coordinates fail assertions.
 */
function createOutgoingCursorTracker() {
	const cursorIngressIds = new Set();
	/** @type {{ x: unknown, y: unknown }[]} */
	const cursorCoords = [];
	/** @type {any[]} */
	const viewportFrames = [];

	function onFrameSent(payload) {
		if (typeof payload === 'string') {
			let msg;
			try { msg = JSON.parse(payload); } catch { return; }
			const messages = Array.isArray(msg?.batch) ? msg.batch : [msg];
			for (const item of messages) {
				if (!item || typeof item !== 'object') continue;
				if (item.type === 'ingress-bind') {
					if (item.kind === CURSOR_MOVE_INGRESS_KIND) cursorIngressIds.add(item.id);
					else cursorIngressIds.delete(item.id);
				} else if (item.type === 'cursor') {
					cursorCoords.push({ x: item.data?.x, y: item.data?.y });
				} else if (item.type === 'cursor-viewport') {
					viewportFrames.push(item);
				}
			}
			return;
		}
		if (payload instanceof Uint8Array || Buffer.isBuffer(payload)) {
			const bytes = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
			if (bytes.byteLength === 0 || bytes[0] !== WIRE_BINARY_TAG) return;
			const parsed = parseBinaryFrame(bytes);
			if (!parsed || !cursorIngressIds.has(parsed.topicId)) return;
			if (parsed.schemaVersion !== CURSOR_MOVE_SCHEMA_VERSION || parsed.payload.byteLength !== 16) {
				cursorCoords.push({ x: Number.NaN, y: Number.NaN });
				return;
			}
			const view = new DataView(parsed.payload.buffer, parsed.payload.byteOffset, 16);
			cursorCoords.push({ x: view.getFloat64(0, false), y: view.getFloat64(8, false) });
		}
	}

	return { onFrameSent, cursorCoords, viewportFrames };
}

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
		await expectOnline(page, 1);

		// Board header should show "X online"
		const presenceText = page.locator('.navbar-end').getByText(/^\d+ online$/);
		await expect(presenceText.first()).toBeVisible();

		// Avatar group should have at least one avatar
		await expect(page.locator('.avatar-group .avatar').first()).toBeVisible();
	});

	test('avatar shows user initials', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForBoardReady(page);
		await expectOnline(page, 1);

		const initials = page.locator('.avatar-group .avatar span');
		await expect(initials.first()).toHaveText(/^\p{L}{2}$/u);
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
		const presenceA = pageA.locator('.navbar-end').getByText(/^\d+ online$/).first();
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
		const tracker = createOutgoingCursorTracker();
		const wsPromise = waitForAppWebSocket(page, {
			timeout: 15_000,
			onOpen(ws) {
				ws.on('framesent', (frame) => tracker.onFrameSent(frame.payload));
			}
		});
		await page.goto(boardUrl, { waitUntil: 'commit' });
		await wsPromise;
		await waitForWS(page);
		await waitForBoardReady(page);
		// Notes can arrive before participation. The canvas only sends a
		// viewport and accepts pointer moves once it has its board topic.
		await expect.poll(() => tracker.viewportFrames.length, { timeout: 15_000 }).toBeGreaterThan(0);

		const canvas = getCanvas(page);
		const box = await canvas.boundingBox();
		const before = tracker.cursorCoords.length;
		await page.mouse.move(box.x + 100, box.y + 100);
		await page.mouse.move(box.x + 200, box.y + 200);

		await expect.poll(() => tracker.cursorCoords.length, { timeout: 5_000 }).toBeGreaterThan(before);
		const { x, y } = tracker.cursorCoords[before];
		expect(Number.isInteger(x) && Number.isInteger(y)).toBe(true);
	});

	test('fractional DPR avoids per-frame backing-store reallocs and sends integer cursor coords + viewport', { timeout: 60000 }, async ({ browser }) => {
		const ctxA = await browser.newContext({ deviceScaleFactor: 1.25, viewport: { width: 991, height: 619 } });
		const ctxB = await browser.newContext({ deviceScaleFactor: 1.25, viewport: { width: 991, height: 619 } });
		const pageA = await ctxA.newPage();
		const pageB = await ctxB.newPage();
		try {
			const tracker = createOutgoingCursorTracker();
			const wsPromise = waitForAppWebSocket(pageA, {
				timeout: 15_000,
				onOpen(ws) {
					ws.on('framesent', (frame) => {
						tracker.onFrameSent(frame.payload);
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
				await expect(p.getByTestId('board-presence-count')).toHaveText('2 on this board', { timeout: 15_000 });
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

			// Every outgoing cursor frame (JSON or binary) must carry integer coordinates,
			// and viewport reports must carry valid integer rects with zoom === 1.
			await expect.poll(
				() => tracker.cursorCoords.length > 0 && tracker.viewportFrames.length > 0,
				{ timeout: 10_000 }
			).toBe(true);

			const { cursorCoords, viewportFrames } = tracker;
			expect(cursorCoords.length).toBeGreaterThan(0);
			for (const coords of cursorCoords) {
				expect(Number.isInteger(coords.x)).toBe(true);
				expect(Number.isInteger(coords.y)).toBe(true);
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

		try {
			await openBoard(pageA, boardUrl);
			await expectOnline(pageA, 1);
			await openHome(pageB);
			await expectBoardPresence(pageB, boardUrl, 1);
		} finally {
			await Promise.allSettled([ctxA.close(), ctxB.close()]);
		}
	});
});
