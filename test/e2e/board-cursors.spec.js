import { test } from '@playwright/test';
import { createBoard, waitForBoardReady } from './helpers.js';
import { expectCursorAt, expectNoCursorAt, keepPointingUntilSeen, pointAt } from './cursor-helpers.js';

// Two visitors with separate identities on one fresh board, so each one is
// the other's remote cursor and nothing else is drawn on either overlay.
async function openPair(browser) {
	const ctxA = await browser.newContext();
	const ctxB = await browser.newContext();
	const a = await ctxA.newPage();
	const b = await ctxB.newPage();
	const path = await createBoard(a, `Cursors ${Date.now()}`);
	await waitForBoardReady(a);
	await b.goto(path);
	await waitForBoardReady(b);
	return { a, b, close: () => Promise.all([ctxA.close(), ctxB.close()]) };
}

// A point on an ellipse around (cx, cy). Points 25 steps apart are more than
// 130px apart, so an arrow drawn at one never overlaps the next one checked.
function orbit(cx, cy, step) {
	const angle = step * 0.07;
	return { x: Math.round(cx + 120 * Math.cos(angle)), y: Math.round(cy + 90 * Math.sin(angle)) };
}
const CHECK_EVERY = 25;

test.describe('Board cursors', () => {
	test('a remote cursor is drawn where its user points and follows them', async ({ browser }) => {
		test.setTimeout(60_000);
		const { a, b, close } = await openPair(browser);
		try {
			await keepPointingUntilSeen(b, a, 200, 200, { timeout: 15_000 });
			await pointAt(b, 460, 320);
			await expectCursorAt(a, 460, 320);
			await expectNoCursorAt(a, 200, 200, { message: 'the old position is cleared' });
		} finally {
			await close();
		}
	});

	test('a remote cursor comes back when its user moves again after holding still', async ({ browser }) => {
		test.setTimeout(90_000);
		const { a, b, close } = await openPair(browser);
		try {
			await keepPointingUntilSeen(b, a, 200, 200, { timeout: 15_000 });
			// The overlay expires a cursor whose last position is older than
			// its maxAge. Waiting for that instead of sleeping a fixed time
			// proves the expiry ran before B moves again.
			await expectNoCursorAt(a, 200, 200, { timeout: 30_000, message: 'the held-still cursor expires' });
			await keepPointingUntilSeen(b, a, 420, 300, {
				timeout: 5_000,
				message: 'the cursor is drawn again once its user moves'
			});
		} finally {
			await close();
		}
	});

	test('remote cursors stay current through minutes of taking turns and moving together', async ({ browser }) => {
		// Two windows on one desk: only one pointer moves at a time. Each turn
		// outlasts the overlay's expiry, so every handover hands the pointer
		// to a user the other side has just expired.
		const TURN_MS = 15_000;
		const TURNS = 10;
		const TOGETHER_MS = 30_000;
		test.setTimeout(TURNS * TURN_MS + TOGETHER_MS + 90_000);

		const { a, b, close } = await openPair(browser);
		try {
			await keepPointingUntilSeen(b, a, 200, 200, { timeout: 15_000 });
			await keepPointingUntilSeen(a, b, 200, 200, { timeout: 15_000 });

			let step = 0;
			for (let turn = 0; turn < TURNS; turn++) {
				const [mover, viewer, who] = turn % 2 === 0 ? [b, a, 'B'] : [a, b, 'A'];
				const until = Date.now() + TURN_MS;
				let last = null;
				while (Date.now() < until) {
					const p = orbit(320, 220, step++);
					await pointAt(mover, p.x, p.y, 2);
					if (step % CHECK_EVERY !== 0) continue;
					const at = `turn ${turn + 1}, ${who} moving`;
					await expectCursorAt(viewer, p.x, p.y, { message: `${at}: drawn at its current point` });
					if (last) await expectNoCursorAt(viewer, last.x, last.y, { message: `${at}: not left at its previous point` });
					last = p;
				}
			}

			// Both pointers at once, on orbits far enough apart not to overlap.
			const until = Date.now() + TOGETHER_MS;
			let last = null;
			while (Date.now() < until) {
				const pa = orbit(320, 220, step);
				const pb = orbit(760, 220, step);
				step++;
				await Promise.all([pointAt(a, pa.x, pa.y, 2), pointAt(b, pb.x, pb.y, 2)]);
				if (step % CHECK_EVERY !== 0) continue;
				await expectCursorAt(b, pa.x, pa.y, { message: 'together: B draws A at its current point' });
				await expectCursorAt(a, pb.x, pb.y, { message: 'together: A draws B at its current point' });
				if (last) {
					await expectNoCursorAt(b, last.pa.x, last.pa.y, { message: 'together: B does not leave A behind' });
					await expectNoCursorAt(a, last.pb.x, last.pb.y, { message: 'together: A does not leave B behind' });
				}
				last = { pa, pb };
			}
		} finally {
			await close();
		}
	});
});
