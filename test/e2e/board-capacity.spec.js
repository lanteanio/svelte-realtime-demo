import { expect, test } from '@playwright/test'
import pg from 'pg'
import { waitForWS } from './helpers.js'
import { connect, envelopes, visitor } from './visitor-sockets.js'
import { callRpc } from './ws-rpc.js'

test('a visitor at the board limit sees a refusal and its aggregate metric', async ({ page, baseURL }) => {
	test.skip(process.env.LOCAL_E2E !== '1', 'uses the disposable local PostgreSQL harness')
	const dbURL = process.env.DATABASE_URL
	if (!dbURL || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(dbURL).hostname)) throw new Error('loopback PostgreSQL required')
	const db = new pg.Pool({ connectionString: dbURL })
	const sockets = []
	const slugs = []
	try {
		await page.goto('/')
		await waitForWS(page)
		const identity = (await page.context().cookies()).find(cookie => cookie.name === 'identity')
		expect(identity).toBeTruthy()
		const socket = await connect(baseURL, 'identity=' + identity.value, sockets)
		for (let index = 0; index < 8; index++) {
			const board = await callRpc(socket.ws, 'boards/createBoard', ['Capacity fixture ' + index], { idempotencyKey: crypto.randomUUID() })
			slugs.push(board.slug)
		}
		await page.getByLabel('New board name').fill('Ninth board')
		await page.getByTestId('create-board').click()
		await expect(page.getByRole('alert')).toContainText('You have reached your board storage limit')
		await expect(page.getByLabel('New board name')).toHaveValue('Ninth board')
		await expect(async () => {
			const response = await page.request.get('/metrics', { headers: { 'x-scrape-token': process.env.METRICS_SCRAPE_TOKEN } })
			expect(response.status()).toBe(200)
			const metrics = await response.text()
			expect(metrics).toMatch(/demo_board_capacity_rejections_total\{scope="visitor"\} [1-9]/)
			for (const [family, resource, expected] of [['used', 'boards', 8], ['limit', 'boards', 8], ['limit', 'notes', 512], ['limit', 'bytes', 786432]]) {
				const line = metrics.split('\n').find(line => line.startsWith('demo_board_capacity_' + family + '{') && line.includes('scope="visitor"') && line.includes('resource="' + resource + '"'))
				expect(Number(line?.split(' ').at(-1))).toBe(expected)
			}
		}).toPass({ timeout: 5000 })
	} finally {
		for (const socket of sockets) socket.close()
		try { await db.query('DELETE FROM board WHERE slug = ANY($1::text[])', [slugs]) }
		finally { await db.end() }
	}
})

test('Forget detaches the creator quota stamps and retains shared notes from both visitors', async ({ playwright,baseURL }) => {
	test.skip(process.env.LOCAL_E2E !== '1', 'uses the disposable local PostgreSQL harness')
	const url = new URL(process.env.DATABASE_URL)
	expect(['127.0.0.1','localhost','[::1]']).toContain(url.hostname)
	const db = new pg.Pool({connectionString:url.href})
	const sockets = []
	let board
	async function add(socket, text) {
		return callRpc(socket.ws,'boards/notes/createNote',[board.board_id,{content:text}],{idempotencyKey:crypto.randomUUID()})
	}
	try {
		const subject = await connect(baseURL,await visitor(playwright,baseURL),sockets)
		const other = await connect(baseURL,await visitor(playwright,baseURL),sockets)
		board = await callRpc(subject.ws,'boards/createBoard',['Quota ownership'],{idempotencyKey:crypto.randomUUID()})
		const owned = await add(subject,'shared')
		const kept = await add(other,'kept')
		const read = async () => (await db.query('SELECT note_id,capacity_owner,content FROM note WHERE board_id=$1',[board.board_id])).rows
		const before = await read()
		const original = before.find(row=>row.note_id===owned.note_id).capacity_owner
		const stranger = before.find(row=>row.note_id===kept.note_id)
		expect(original).toBeTruthy()
		expect(stranger.capacity_owner).not.toBe(original)
		const result = await callRpc(subject.ws,'demos/forget/forgetMe',[])
		expect(result.ok).toBe(true)
		expect(result.surfaces.boardCapacityOwner).toBe(2)
		const [b] = (await db.query('SELECT capacity_owner FROM board WHERE board_id=$1',[board.board_id])).rows
		const after = await read()
		expect(b.capacity_owner).toBe('00000000-0000-0000-0000-000000000000')
		expect(after.find(row=>row.note_id===owned.note_id)).toMatchObject({capacity_owner:b.capacity_owner,content:'shared'})
		expect(after.find(row=>row.note_id===kept.note_id)).toEqual(stranger)
		expect((await db.query('SELECT scope FROM board_capacity_usage WHERE scope=$1',['visitor:'+original])).rowCount).toBe(0)
	} finally {
		for (const socket of sockets) socket.terminate()
		try { if (board) await db.query('DELETE FROM board WHERE board_id=$1',[board.board_id]) }
		finally { await db.end() }
	}
})

test('cookie-less reconnect churn shares one anonymous source quota without collapsing cookie-backed visitors', async ({ playwright, baseURL }) => {
	test.skip(process.env.LOCAL_E2E !== '1', 'uses the disposable local PostgreSQL harness')
	const url = new URL(process.env.DATABASE_URL)
	expect(['127.0.0.1', 'localhost', '[::1]']).toContain(url.hostname)
	const db = new pg.Pool({ connectionString: url.href })
	const sockets = []
	const slugs = []
	let previousBoardLimit
	try {
		for (let index = 0; index < 8; index++) {
			const anon = await connect(baseURL, '', sockets)
			const created = await callRpc(anon.ws, 'boards/createBoard', ['Anon churn ' + index], { idempotencyKey: crypto.randomUUID() })
			slugs.push(created.slug)
			anon.ws.close()
		}
		const owners = (await db.query('SELECT DISTINCT capacity_owner FROM board WHERE slug = ANY($1::text[])', [slugs])).rows
		expect(owners).toHaveLength(1)
		expect(owners[0].capacity_owner).toBeTruthy()
		expect(owners[0].capacity_owner).not.toBe('00000000-0000-0000-0000-000000000000')

		const forgetter = await connect(baseURL, '', sockets)
		const forgotten = await callRpc(forgetter.ws, 'demos/forget/forgetMe', [])
		expect(forgotten.ok).toBe(true)
		expect(forgotten.surfaces.boardCapacityOwner).toBe(0)
		forgetter.ws.close()

		const ninth = await connect(baseURL, '', sockets)
		await expect(callRpc(ninth.ws, 'boards/createBoard', ['Anon churn 8'], { idempotencyKey: crypto.randomUUID() }))
			.rejects.toMatchObject({ code: 'FULL' })

		const identified = await connect(baseURL, await visitor(playwright, baseURL), sockets)
		const separate = await callRpc(identified.ws, 'boards/createBoard', ['Identified behind same source'], { idempotencyKey: crypto.randomUUID() })
		slugs.push(separate.slug)
		expect(separate.slug).toBeTruthy()
		const charges = (await db.query('SELECT DISTINCT capacity_source FROM board WHERE slug = ANY($1::text[])', [slugs])).rows
		expect(charges).toHaveLength(1)
		expect(charges[0].capacity_source).toMatch(/^[a-f\d-]{36}$/)
		const source = charges[0].capacity_source
		const { rows: [accounting] } = await db.query(
			`SELECT
				(SELECT boards FROM board_capacity_usage WHERE scope='source:' || $1::text) AS charged,
				(SELECT count(*) FROM board WHERE capacity_source=$1::uuid) AS retained`,
			[source]
		)
		expect(Number(accounting.retained)).toBeGreaterThanOrEqual(slugs.length)
		expect(accounting.charged).toBe(accounting.retained)

		const { rows: [sourceLimit] } = await db.query("SELECT boards FROM board_capacity_limit WHERE kind='source'")
		previousBoardLimit = sourceLimit.boards
		await db.query("UPDATE board_capacity_limit SET boards=$1 WHERE kind='source'", [accounting.retained])
		const additional = await connect(baseURL, await visitor(playwright, baseURL), sockets)
		const refused = callRpc(additional.ws, 'boards/createBoard', ['Network share full'], { idempotencyKey: crypto.randomUUID() })
			.then(board => { slugs.push(board.slug); return board })
		await expect(refused).rejects.toMatchObject({ code: 'FULL' })
		const reply = envelopes(additional.frames).find(frame => frame?.topic === '__rpc')
		expect(reply?.data).toMatchObject({
			code: 'FULL',
			error: 'Your network address has reached its shared board storage limit. Wait for old boards or notes to be removed.'
		})

		const peer = await connect(baseURL, '', sockets, { localAddress: '127.0.0.2' })
		const peerBoard = await callRpc(peer.ws, 'boards/createBoard', ['Separate network share'], { idempotencyKey: crypto.randomUUID() })
		slugs.push(peerBoard.slug)
		expect(peerBoard.slug).toBeTruthy()
	} finally {
		for (const socket of sockets) socket.terminate()
		try {
			if (previousBoardLimit !== undefined) {
				await db.query("UPDATE board_capacity_limit SET boards=$1 WHERE kind='source'", [previousBoardLimit])
			}
			if (slugs.length) await db.query('DELETE FROM board WHERE slug = ANY($1::text[])', [slugs])
		}
		finally { await db.end() }
	}
})
