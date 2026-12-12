import { expect, test } from '@playwright/test';
import { createBoard, isAppWebSocket, waitForBoardReady } from './helpers.js';
import { boardNotes, createNoteAt, editNote, expectOnline } from './board-helpers.js';
import { expectCursorAt, expectNoCursorAt, keepPointingUntilSeen, pointAt } from './cursor-helpers.js';
import { frameEvents } from './wire-frames.js';

// Two visitors with separate identities on one fresh board, so each one is
// the other's remote cursor and nothing else is drawn on either overlay.
async function openPair(browser, observe = false) {
	const ctxA = await browser.newContext();
	const ctxB = await browser.newContext();
	const a = await ctxA.newPage();
	const b = await ctxB.newPage();
	const meters = observe ? [traffic(a), traffic(b)] : [];
	const path = await createBoard(a, `Cursors ${Date.now()}`);
	await waitForBoardReady(a);
	await b.goto(path);
	await waitForBoardReady(b);
	return { a, b, meters, close: () => Promise.all([ctxA.close(), ctxB.close()]) };
}

// Presence, viewport and cursor catalog messages can legitimately be JSON.
// Only position updates are expected to stay binary after the first moves.
function carriesPosition(text) {
	let frame;
	try { frame = JSON.parse(text); } catch { return false; }
	const events = Array.isArray(frame?.batch) ? frame.batch : frameEvents(frame);
	return events.some((item) => item?.type === 'cursor' ||
		(item?.topic?.startsWith?.('__cursor:') && ['update', 'bulk'].includes(item.event)));
}

// Measure WebSocket payloads as delivered to the browser. Keep only counters,
// never the messages. Install before navigation so no socket is missed.
function traffic(page) {
	const empty = () => ({ frames: 0, bytes: 0, binary: 0, largest: 0, cursorText: 0 });
	let sent = empty();
	let received = empty();
	let opened = 0;
	function count(total, payload) {
		const size = Buffer.byteLength(payload);
		total.frames++;
		total.bytes += size;
		total.largest = Math.max(total.largest, size);
		if (Buffer.isBuffer(payload)) total.binary++;
		else if (carriesPosition(payload)) total.cursorText++;
	}
	page.on('websocket', (ws) => {
		if (!isAppWebSocket(ws)) return;
		opened++;
		ws.on('framesent', ({ payload }) => count(sent, payload));
		ws.on('framereceived', ({ payload }) => count(received, payload));
	});
	return () => {
		const sample = { sent, received, opened };
		sent = empty();
		received = empty();
		opened = 0;
		return sample;
	};
}

// Two pointers, two steps per move. The browser may coalesce pointer events
// or deliver fewer steps on a busy runner. Scale the totals to 60 input steps
// per second per peer so a slow machine cannot hide duplicate sends or a
// return to verbose positions. The server may flush the two movers separately.
function expectTraffic({ sent, received, opened }, seconds, steps) {
	expect(opened, 'no replacement socket during movement').toBe(0);
	for (const [direction, sample] of Object.entries({ sent, received })) {
		const outbound = direction === 'sent';
		expect(sample.binary / seconds, direction + ' binary frames/s').toBeGreaterThan(5);
		expect(sample.cursorText, direction + ' JSON cursor frames').toBe(0);
		expect(sample.frames * 60 / steps, direction + ' frames/s at 60 Hz').toBeLessThan(outbound ? 64 : 128);
		expect(sample.bytes * 60 / steps, direction + ' bytes/s at 60 Hz').toBeLessThan(outbound ? 2048 : 6144);
	}
}

function roster(page) {
	return page.getByTestId('board-presence-count').locator('..').locator('[data-tip]')
		.evaluateAll((avatars) => avatars.map((avatar) => avatar.getAttribute('data-tip')).sort());
}

async function expectBoard(page, names, text) {
	await expectOnline(page, 2);
	await expect.poll(() => roster(page)).toEqual(names);
	await expect(boardNotes(page).locator('p')).toHaveText(text);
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

		const { a, b, meters, close } = await openPair(browser, true);
		try {
			await keepPointingUntilSeen(b, a, 200, 200, { timeout: 15_000 });
			await keepPointingUntilSeen(a, b, 200, 200, { timeout: 15_000 });

			await expectOnline(a, 2);
			const names = await roster(a);
			expect(names).toHaveLength(2);
			const checkBoth = (text) => Promise.all([expectBoard(a, names, text), expectBoard(b, names, text)]);
			await createNoteAt(a, 520, 400, 'Start');
			await checkBoth('Start');
			// Exclude navigation, initial full snapshots and cursor negotiation.
			meters.forEach((take) => take());
			const turnsStart = Date.now();
			let step = 0;
			let text = 'Start';
			for (let turn = 0; turn < TURNS; turn++) {
				const [mover, viewer, who] = turn % 2 === 0 ? [b, a, 'B'] : [a, b, 'A'];
				text = `Edit ${turn + 1} by ${who}`;
				await editNote(boardNotes(mover), text);
				await checkBoth(text);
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
				expect(last, `turn ${turn + 1} exercised cursor checks`).not.toBeNull();
				await checkBoth(text);
			}

			// Both pointers at once, on orbits far enough apart not to overlap.
			const turns = meters.map((take) => take());
			const start = Date.now();
			const firstStep = step;
			const until = start + TOGETHER_MS;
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
			expect(last, 'both pointers exercised cursor checks').not.toBeNull();
			const seconds = (Date.now() - start) / 1000;
			const moves = (step - firstStep) * 2;
			const together = meters.map((take) => take());
			const report = JSON.stringify({
				turns: { seconds: (start - turnsStart) / 1000, moves: firstStep * 2, peers: turns },
				together: { seconds, movesPerPeer: moves, peers: together }
			});
			console.log('BOARD_TRAFFIC ' + report);
			await test.info().attach('board-traffic.json', { body: report, contentType: 'application/json' });
			await checkBoth(text);
			await editNote(boardNotes(b), 'Finish');
			await checkBoth('Finish');
			for (const sample of turns) {
				expect(sample.opened, 'stable socket across all turns').toBe(0);
				expect(sample.sent.cursorText + sample.received.cursorText, 'binary movement during edits').toBe(0);
			}
			for (const sample of together) expectTraffic(sample, seconds, moves);
		} finally {
			await close();
		}
	});
});
