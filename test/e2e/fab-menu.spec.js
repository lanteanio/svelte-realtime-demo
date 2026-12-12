import { test, expect } from '@playwright/test';
import pg from 'pg';
import { createBoard, createNote, getNotes, waitForBoardReady, waitForWS } from './helpers.js';
import { clickFabAction } from './board-helpers.js';
import { connect, issuedIdentityCookie } from './visitor-sockets.js';
import { callRpc } from './ws-rpc.js';

let boardUrl;

test.describe.serial('FAB Menu Actions', () => {
	test('setup: create board with multiple notes', async ({ page }) => {
		boardUrl = await createBoard(page, `FAB Test ${Date.now()}`);
		await waitForBoardReady(page);

		// Create 3 notes at well-separated positions so double-clicks don't
		// accidentally land on an existing note (which would open edit mode instead)
		await createNote(page, 100, 120);
		await createNote(page, 500, 120);
		await createNote(page, 100, 400);

		const count = await getNotes(page).count();
		expect(count).toBe(3);
	});

	test('FAB trigger button is visible', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);
		const fab = page.locator('.fab-trigger');
		await expect(fab).toBeVisible();
	});

	test('pressing Enter on the FAB reveals named actions', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const fab = page.getByRole('button', { name: 'Arrange board' });
		await fab.press('Enter');

		// Located by the label each action carries, not by the colour it wears.
		// The colours here are differentiation between four sibling buttons, so
		// asserting them pinned a design choice rather than the menu's contents:
		// a renamed or removed action passes as long as some element keeps the
		// class, and re-dressing a button fails a test that has nothing to do
		// with dress. The tooltip is what a visitor reads to tell them apart.
		for (const label of ['Tidy z-order', 'Re-arrange by color', 'Shuffle notes', 'Group by author']) {
			await expect(page.getByRole('button', { name: label })).toBeVisible();
		}

		// Shuffle must not wear the warning dress. In this app that yellow means
		// one thing - a control that induces chaos or failure on purpose - and
		// Shuffle rearranges a layout rather than breaking anything, so wearing
		// it made the colour stop predicting behaviour everywhere else. Asserted
		// as absence of that specific class rather than presence of the current
		// one, because the vocabulary rule is what must hold; which neutral hue
		// it wears instead is a design choice that may change.
		await expect(
			page.locator('[data-tip="Shuffle notes"] button'),
			'warning is reserved for controls that deliberately break something'
		).not.toHaveClass(/btn-warning/);
	});

	test('tidy notes rearranges z-order', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		await clickFabAction(page, 'Tidy z-order');
		await page.waitForTimeout(2000);

		expect(await getNotes(page).count()).toBe(3);
	});

	test('rearrange by color moves notes into columns', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const positionsBefore = await getNotes(page).evaluateAll((notes) =>
			notes.map((n) => ({ left: n.style.left, top: n.style.top }))
		);

		await clickFabAction(page, 'Re-arrange by color');
		await page.waitForTimeout(2000);

		const positionsAfter = await getNotes(page).evaluateAll((notes) =>
			notes.map((n) => ({ left: n.style.left, top: n.style.top }))
		);

		const changed = positionsAfter.some(
			(p, i) => p.left !== positionsBefore[i]?.left || p.top !== positionsBefore[i]?.top
		);
		expect(changed).toBe(true);
	});

	test('shuffle moves notes into separate cells', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const positionsBefore = await getNotes(page).evaluateAll((notes) =>
			notes.map((n) => ({ left: n.style.left, top: n.style.top }))
		);

		await clickFabAction(page, 'Shuffle notes');
		await page.waitForTimeout(2000);

		const positionsAfter = await getNotes(page).evaluateAll((notes) =>
			notes.map((n) => ({ left: n.style.left, top: n.style.top }))
		);

		const changed = positionsAfter.some(
			(p, i) => p.left !== positionsBefore[i]?.left || p.top !== positionsBefore[i]?.top
		);
		expect(changed).toBe(true);
	});

	test('group by author rearranges notes', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const positionsBefore = await getNotes(page).evaluateAll((notes) =>
			notes.map((n) => ({ left: n.style.left, top: n.style.top }))
		);

		await clickFabAction(page, 'Group by author');
		await page.waitForTimeout(2000);

		const positionsAfter = await getNotes(page).evaluateAll((notes) =>
			notes.map((n) => ({ left: n.style.left, top: n.style.top }))
		);

		const changed = positionsAfter.some(
			(p, i) => p.left !== positionsBefore[i]?.left || p.top !== positionsBefore[i]?.top
		);
		expect(changed).toBe(true);
	});

	test('close button dismisses FAB menu', async ({ page }) => {
		await page.goto(boardUrl);
		await waitForWS(page);
		await waitForBoardReady(page);

		const fab = page.getByRole('button', { name: 'Arrange board' });
		await fab.click();
		const close = page.getByRole('button', { name: 'Close arrangement actions' });
		await close.click();
		await expect(close).toHaveCount(0);
		await expect(fab).toBeFocused();
	});
});

// The group arrangements on a board too big for one column per group: 290
// notes of one color by one author cascade past the bottom of the board in a
// single column (y 10155 against the note table's 10000), and 41 single-note
// authors run one column each past its right edge. Seeded straight into the
// harness Postgres, where those bounds are enforced: hundreds of notes through
// the UI would meet the RPC rate limit long before they met the bounds.
test.describe('FAB arrangements on a large board', () => {
	test.skip(process.env.LOCAL_E2E !== '1', 'seeds the harness Postgres, which only the local e2e harness provides');

	const BULK = 290;
	const AUTHORS = 41;

	function harnessDatabase() {
		const raw = process.env.DATABASE_URL;
		if (!raw) throw new Error('DATABASE_URL is not set; the local e2e harness provides it');
		if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(raw).hostname)) {
			throw new Error(`refusing a non-loopback Postgres: ${new URL(raw).host}`);
		}
		return new pg.Client({ connectionString: raw, connectionTimeoutMillis: 5000 });
	}

	async function query(text, params) {
		const client = harnessDatabase();
		await client.connect();
		try {
			return await client.query(text, params);
		} finally {
			await client.end();
		}
	}

	/** Charge seeded notes to the board creator and retire the fixture after the check. */
	async function withSeededBoard(page, verify, { bulk = BULK, authors = AUTHORS, contentLength = 0 } = {}) {
		// The UI's create action immediately opens the empty board. Direct SQL
		// sends no mutation to invalidate that snapshot, so seed before the
		// first board subscription using the same visitor's creation RPC.
		const response = await page.request.get('/__data.json');
		expect(response.status()).toBe(200);
		const cookie = issuedIdentityCookie(response.headers()['set-cookie']);
		expect(cookie).toBeTruthy();
		const sockets = [];
		let slug;
		try {
			const { ws } = await connect(new URL(response.url()).origin, cookie, sockets);
			const board = await callRpc(ws, 'boards/createBoard', [`FAB Large ${Date.now()}`], { idempotencyKey: crypto.randomUUID() });
			slug = board.slug;
			const seeded = await query(`
				INSERT INTO note (board_id, content, x, y, color, creator_name, z_index, capacity_owner)
				SELECT b.board_id, repeat('x', $4::int), 200, 200,
				       CASE WHEN g <= $2 THEN '#fef08a' ELSE '#bfdbfe' END,
				       CASE WHEN g <= $2 THEN 'Bulk Author' ELSE 'Author ' || g END,
				       0, b.capacity_owner
				  FROM board AS b, generate_series(1, $2::int + $3::int) AS g
				 WHERE b.slug = $1 AND b.capacity_owner IS NOT NULL
			`, [slug, bulk, authors, contentLength]);
			expect(seeded.rowCount, 'notes seeded under the board creator').toBe(bulk + authors);
			await page.goto(`/board/${slug}`);
			await waitForBoardReady(page);
			await expect(getNotes(page)).toHaveCount(bulk + authors);
			await verify(slug, { ws, boardId: board.board_id });
		} finally {
			for (const socket of sockets) socket.close();
			if (slug) await query('DELETE FROM board WHERE slug = $1', [slug]);
		}
	}

	const storedPositions = async (slug) => (await query(`
		SELECT n.x, n.y FROM note AS n JOIN board AS b ON b.board_id = n.board_id WHERE b.slug = $1
	`, [slug])).rows;

	async function verifyRenderedPositions(page, positions) {
		const seen = new Set();
		const canvas = page.getByTestId('board-canvas');
		for (const { x, y } of positions) {
			const key = `${x},${y}`;
			if (seen.has(key)) continue;
			await canvas.evaluate((node, point) => node.scrollTo(point.x, point.y), { x, y });
			await expect.poll(async () => {
				const visible = await getNotes(page).evaluateAll(notes => notes.map(note =>
					`${parseFloat(note.style.left)},${parseFloat(note.style.top)}`));
				for (const position of visible) seen.add(position);
				return seen.has(key);
			}, { message: `note at ${key}` }).toBe(true);
		}
	}

	for (const label of ['Re-arrange by color', 'Group by author']) {
		test(`${label} gives every note a place of its own`, async ({ page }) => {
			test.setTimeout(90_000);
			await withSeededBoard(page, async (slug) => {
				const pageErrors = [];
				page.on('pageerror', (error) => pageErrors.push(error));

				await clickFabAction(page, label);
				// Seeded on one spot, so a distinct position per note is the layout
				// having been written: an arrangement that fails writes nothing.
				await expect.poll(async () => new Set((await storedPositions(slug)).map(({ x, y }) => `${x},${y}`)).size,
					{ timeout: 15_000, message: 'stored positions' }).toBe(BULK + AUTHORS);
				await verifyRenderedPositions(page, await storedPositions(slug));
				await expect(page.getByTestId('arrange-error')).toHaveCount(0);
				expect(pageErrors).toEqual([]);
			});
		});
	}

	// Together these notes are larger than one replay entry may be, so a
	// visitor sees the arrangement only if each moved note travels on its own.
	test('an arrangement of a content-heavy board reaches every visitor', async ({ page, browser }) => {
		test.setTimeout(90_000);
		const NOTES = 150;
		await withSeededBoard(page, async (slug) => {
			const observerContext = await browser.newContext();
			try {
				const observer = await observerContext.newPage();
				await observer.goto(`/board/${slug}`);
				await waitForBoardReady(observer);
				await expect(getNotes(observer)).toHaveCount(NOTES);

				await clickFabAction(page, 'Shuffle notes');
				await expect.poll(async () => new Set((await storedPositions(slug)).map(({ x, y }) => `${x},${y}`)).size,
					{ timeout: 15_000, message: 'stored positions' }).toBe(NOTES);
				const stored = await storedPositions(slug);
				await verifyRenderedPositions(observer, stored);
				await verifyRenderedPositions(page, stored);
				await expect(page.getByTestId('arrange-error')).toHaveCount(0);
			} finally {
				await observerContext.close();
			}
		}, { bulk: NOTES, authors: 0, contentLength: 2000 });
	});

	// Hold the arrangement after its read and verify a simultaneous create
	// waits on the board lock, then reaches both visitors after the layout.
	test('a note added while an arrangement runs stays on every board view', async ({ page, browser }) => {
		test.setTimeout(60_000);
		const SEEDED = 4;
		await withSeededBoard(page, async (slug, { ws, boardId }) => {
			const observerContext = await browser.newContext();
			const blocker = harnessDatabase();
			await blocker.connect();
			let holding = false;
			try {
				const observer = await observerContext.newPage();
				await observer.goto(`/board/${slug}`);
				await waitForBoardReady(observer);
				await expect(getNotes(observer)).toHaveCount(SEEDED);

				await blocker.query('BEGIN');
				holding = true;
				await blocker.query('SELECT 1 FROM note WHERE board_id = $1 ORDER BY created_at, note_id LIMIT 1 FOR UPDATE', [boardId]);
				await clickFabAction(page, 'Re-arrange by color');
				// The arrangement's transaction holds a 5 s lock timeout from here on.
				await expect.poll(async () => Number((await blocker.query(
					'SELECT count(*) AS waiting FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))'
				)).rows[0].waiting), { timeout: 3_000, message: 'arrangement waits on the held note' }).toBe(1);

				const content = `Added mid-arrangement ${crypto.randomUUID().slice(0, 8)}`;
				const creating = callRpc(ws, 'boards/notes/createNote', [boardId, { content, x: 600, y: 300 }], { idempotencyKey: crypto.randomUUID() });
				await expect.poll(async () => Number((await blocker.query(`
					SELECT count(*) AS waiting FROM pg_locks
					WHERE locktype = 'advisory' AND classid = 7319 AND objid = hashtext($1)::oid AND NOT granted
				`, [boardId])).rows[0].waiting), { timeout: 2_000, message: 'creation waits on the arrangement' }).toBe(1);
				await blocker.query('COMMIT');
				holding = false;
				await creating;

				const seededPositions = async () => (await query(
					"SELECT x, y FROM note WHERE board_id = $1 AND content = ''", [boardId])).rows;
				await expect.poll(async () => new Set((await seededPositions()).map(({ x, y }) => `${x},${y}`)).size,
					{ timeout: 10_000, message: 'arranged positions' }).toBe(SEEDED);
				const arranged = await seededPositions();
				for (const view of [page, observer]) {
					await verifyRenderedPositions(view, arranged);
					await expect(getNotes(view)).toHaveCount(SEEDED + 1);
					await expect(getNotes(view).filter({ hasText: content })).toHaveCount(1);
				}
				await expect(page.getByTestId('arrange-error')).toHaveCount(0);
			} finally {
				if (holding) await blocker.query('ROLLBACK').catch(() => {});
				await blocker.end();
				await observerContext.close();
			}
		}, { bulk: SEEDED, authors: 0 });
	});

	test('a failed arrangement is shown, not left to the console', async ({ page }) => {
		const path = await createBoard(page, `FAB Error ${Date.now()}`);
		// Every frame passes through except the rearrange call, which is answered
		// with a refusal in the shape the server sends one.
		await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
			const server = ws.connectToServer();
			ws.onMessage((message) => {
				let request = null;
				try { request = JSON.parse(String(message)); } catch {}
				if (request?.rpc === 'boards/notes/rearrangeNotes') {
					ws.send(JSON.stringify({ topic: '__rpc', event: request.id, data: { id: request.id, ok: false, code: 'INTERNAL_ERROR', error: 'staged failure' } }));
					return;
				}
				server.send(message);
			});
			server.onMessage((message) => ws.send(message));
		});
		await page.goto(path);
		await waitForBoardReady(page);
		const pageErrors = [];
		page.on('pageerror', (error) => pageErrors.push(error));

		await clickFabAction(page, 'Re-arrange by color');
		await expect(page.getByTestId('arrange-error')).toContainText('Could not arrange the board: staged failure');
		expect(pageErrors).toEqual([]);
	});
});
