import { expect } from '@playwright/test';
import { getCanvas } from './helpers.js';

// The overlay draws a remote cursor as a 12x18 arrow whose tip sits at the
// mover's board coordinates (CursorOverlay.svelte, ARROW). The name label
// starts 14px to the right, outside this box, so only the arrow counts.
const ARROW_W = 12;
const ARROW_H = 18;
// The filled arrow covers roughly 70 CSS pixels; a stray anti-aliased edge
// from a neighbouring cursor covers a handful. Anything above this is an
// arrow drawn at that point.
const ARROW_MIN_PIXELS = 25;

/**
 * Count the painted pixels of the cursor overlay inside the arrow box whose
 * tip is at board point (x, y). Reads the overlay's own backing store, so it
 * sees exactly what the viewer sees, scroll offset included.
 */
export async function overlayPixelsAt(page, x, y) {
	return page.getByTestId('cursor-overlay').evaluate((canvas, [px, py, w, h]) => {
		const ctx = canvas.getContext('2d');
		if (!ctx || canvas.width === 0) return 0;
		const dpr = canvas.width / canvas.clientWidth;
		const parent = canvas.parentElement;
		const left = Math.round((px - (parent?.scrollLeft ?? 0)) * dpr);
		const top = Math.round((py - (parent?.scrollTop ?? 0)) * dpr);
		const img = ctx.getImageData(left, top, Math.ceil(w * dpr), Math.ceil(h * dpr));
		let painted = 0;
		for (let i = 3; i < img.data.length; i += 4) if (img.data[i] > 0) painted++;
		return Math.round(painted / (dpr * dpr));
	}, [x, y, ARROW_W, ARROW_H]);
}

/** Wait until the viewer paints a remote cursor with its tip at (x, y). */
export async function expectCursorAt(page, x, y, { timeout = 3_000, message } = {}) {
	await expect.poll(() => overlayPixelsAt(page, x, y), {
		timeout,
		message: message ?? `remote cursor painted at (${x}, ${y})`
	}).toBeGreaterThan(ARROW_MIN_PIXELS);
}

/** Wait until the viewer paints nothing where the arrow tip at (x, y) would be. */
export async function expectNoCursorAt(page, x, y, { timeout = 3_000, message } = {}) {
	await expect.poll(() => overlayPixelsAt(page, x, y), {
		timeout,
		message: message ?? `no remote cursor painted at (${x}, ${y})`
	}).toBe(0);
}

/**
 * Point this page's mouse at board point (x, y), arriving through a few
 * intermediate pointermoves the way a real pointer does. Assumes the board
 * is not scrolled, which holds for a fresh board with no notes.
 */
export async function pointAt(page, x, y, steps = 4) {
	const box = await getCanvas(page).boundingBox();
	await page.mouse.move(box.x + x, box.y + y, { steps });
}

/**
 * Keep the mover's pointer busy at board point (x, y), one pointermove about
 * every 100ms alternating with the neighbouring pixel, until the viewer paints
 * the mover's cursor there. Fails after `timeout` with the last pixel count.
 * A pointer that keeps moving is exactly what the viewer must render, and it
 * also covers a first move sent before the mover's board participation was
 * granted, which the client drops.
 */
export async function keepPointingUntilSeen(mover, viewer, x, y, { timeout = 5_000, message } = {}) {
	const deadline = Date.now() + timeout;
	let nudge = 0;
	for (;;) {
		nudge ^= 1;
		await pointAt(mover, x + nudge, y, 1);
		const painted = await overlayPixelsAt(viewer, x, y);
		if (painted > ARROW_MIN_PIXELS) return;
		if (Date.now() >= deadline) {
			throw new Error(`${message ?? `remote cursor painted at (${x}, ${y})`}: ` +
				`${painted} arrow pixels after ${timeout}ms of continuous movement`);
		}
		await viewer.waitForTimeout(100);
	}
}
