import { expect, test } from '@playwright/test'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { auditTraces, displayedIdentity, forget, leaveTraces, openForget } from './forget-helpers.js'
import { waitForBoardReady, waitForWS } from './helpers.js'
import { cursorFor, moveCursor, openMultiplayer, waitForPeers } from './multiplayer-helpers.js'
import { connect } from './visitor-sockets.js'
import { callRpc } from './ws-rpc.js'

const origins = [process.env.BASE_URL, process.env.INSTANCE_B, process.env.INSTANCE_C, process.env.INSTANCE_D]
	.filter(Boolean).map(url => assertSafeE2ETarget(url).origin)

test.skip(origins.length < 2, 'requires isolated replicas')
test.describe.configure({ timeout: 60_000 })

async function savedCookie(context) {
	const cookie = (await context.cookies()).find(value => value.name === 'identity')
	expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax' })
	return `identity=${cookie.value}`
}

async function visitFlags(page, origin) {
	await page.goto(`${origin}/demos/flags`)
	await waitForWS(page)
	await expect(page.getByTestId('fl-loading')).toHaveCount(0, { timeout: 15_000 })
}

async function blockDocumentCookie(page) {
	// Load the real document, then discard its cookie before hydration opens a socket.
	await page.route('**/_app/immutable/entry/start.*.js', async route => {
		await page.context().clearCookies({ name: 'identity' })
		await route.continue()
	})
}

test('one saved visitor keeps its rollout cohort and identity across replica visits and field changes', async ({ browser }) => {
	const context = await browser.newContext()
	const page = await context.newPage()
	const sockets = []
	try {
		await visitFlags(page, origins[0])
		const cookie = await savedCookie(context)
		const initial = await connect(origins[0], cookie, sockets)
		const identity = await callRpc(initial.ws, 'visitor/myIdentity', [])
		expect(identity).toMatchObject({ temporary: false, org: 'acme', tenant: null })
		const bucket = (await page.getByTestId('fl-bucket').textContent()).trim()
		expect(bucket).toMatch(/^\d{1,2}$/)

		await page.goto(`${origins[1]}/demos/denials`)
		await expect(page.getByTestId('my-org')).toHaveText('acme')
		await page.getByTestId('switch-globex').click()
		await expect(page.getByTestId('my-org')).toHaveText('globex')
		await expect(page.getByTestId('my-identity').locator('strong')).toHaveText(identity.name)

		await page.goto(`${origins[2] ?? origins[0]}/demos/tenants`)
		await page.getByTestId('tn-set-acme').click()
		await expect(page.getByTestId('tn-active-tenant')).toHaveText('acme')
		await expect(page.getByTestId('tn-ws-pending')).toHaveCount(0)

		for (const origin of origins) {
			await visitFlags(page, origin)
			await expect(page.getByTestId('visitor-name')).toHaveText(identity.name)
			await expect(page.getByTestId('fl-bucket')).toHaveText(bucket)
			expect(await savedCookie(context)).toBe(cookie)
			const socket = await connect(origin, cookie, sockets)
			expect(await callRpc(socket.ws, 'visitor/myIdentity', [])).toEqual({ ...identity, org: 'globex', tenant: 'acme' })
		}
		await page.reload()
		await expect(page.getByTestId('fl-bucket')).toHaveText(bucket)
	} finally {
		for (const socket of sockets) socket.terminate()
		await context.close()
	}
})

test('a browser that declines the cookie sees its socket identity, only peer cursors and no stable cohort', async ({ browser }) => {
	const temporary = await browser.newContext()
	const peer = await browser.newContext()
	const a = await temporary.newPage()
	const b = await peer.newPage()
	const sockets = []
	let operator
	try {
		await blockDocumentCookie(a)
		await openMultiplayer(a, `${origins[0]}/demos/multiplayer`)
		await expect(a.getByTestId('temporary-identity')).toBeVisible()
		expect((await temporary.cookies()).some(cookie => cookie.name === 'identity')).toBe(false)
		await expect(a.getByTestId('mp-roster-other')).toHaveCount(0)

		await openMultiplayer(b, `${origins[1]}/demos/multiplayer`)
		const { nameA, nameB } = await waitForPeers(a, b)
		await expect(a.getByTestId('visitor-name')).toHaveText(nameA)
		await moveCursor(a, 0.3, 0.4)
		await expect(cursorFor(b, nameA)).toBeVisible()
		await moveCursor(b, 0.7, 0.6)
		await expect(cursorFor(a, nameB)).toBeVisible()
		await expect(a.getByTestId('mp-cursor')).toHaveCount(1)
		await expect(a.getByTestId('mp-roster-other')).toHaveCount(1)

		await a.goto(`${origins[2] ?? origins[0]}/demos/collab-editor`)
		await expect(a.getByTestId('temporary-identity')).toBeVisible()
		await expect(a.getByTestId('collab-doc-synced')).toHaveText('synced')
		await expect(a.getByText('0 others in this room', { exact: true })).toHaveCount(2)

		operator = await connect(origins[1], await savedCookie(peer), sockets)
		await callRpc(operator.ws, 'demos/flags/setFlag', ['dark-launch', { enabled: true, rolloutPct: 100 }])
		await visitFlags(a, origins[3] ?? origins[0])
		await expect(a.getByTestId('fl-live-rollout')).toHaveText('100%')
		await expect(a.getByTestId('fl-bucket')).toHaveText('temporary session')
		await expect(a.getByTestId('fl-checkout-tile')).toContainText('Old checkout')

		await a.goto(`${origins[0]}/demos/denials`)
		await expect(a.getByText('Switching organizations requires a saved visitor session.')).toBeVisible()
		await expect(a.getByTestId('switch-globex')).toBeDisabled()
		await a.goto(`${origins[1]}/demos/tenants`)
		await expect(a.getByText('Switching tenants requires a saved visitor session.')).toBeVisible()
		await expect(a.getByTestId('tn-set-acme')).toBeDisabled()
	} finally {
		try {
			if (operator) await callRpc(operator.ws, 'demos/flags/setFlag', ['dark-launch', { enabled: false, rolloutPct: 0 }])
		} finally {
			for (const socket of sockets) socket.terminate()
			await Promise.allSettled([temporary.close(), peer.close()])
		}
	}
})

test('a temporary board cursor reaches the other worker without echoing in its own overlay', async ({ browser }) => {
	const temporary = await browser.newContext()
	const observer = await browser.newContext()
	const a = await temporary.newPage()
	const b = await observer.newPage()
	const sockets = []
	try {
		await b.goto(`${origins[1]}/`)
		const owner = await connect(origins[1], await savedCookie(observer), sockets)
		const board = await callRpc(owner.ws, 'boards/createBoard', ['Temporary cursor'])
		await blockDocumentCookie(a)
		await Promise.all([
			a.goto(`${origins[0]}/board/${board.slug}`),
			b.goto(`${origins[1]}/board/${board.slug}`)
		])
		await Promise.all([waitForBoardReady(a), waitForBoardReady(b)])
		await expect(a.getByTestId('temporary-identity')).toBeVisible()
		await expect(a.getByText('2 on this board', { exact: true })).toBeVisible()

		const sender = a.locator('canvas.absolute.pointer-events-none')
		const receiver = b.locator('canvas.absolute.pointer-events-none')
		const frame = await sender.boundingBox()
		expect(frame).toBeTruthy()
		await a.mouse.move(frame.x + 120, frame.y + 150, { steps: 4 })
		const painted = canvas => canvas.evaluate(element => {
			const pixels = element.getContext('2d').getImageData(0, 0, element.width, element.height).data
			return pixels.some((channel, index) => index % 4 === 3 && channel !== 0)
		})
		await expect.poll(() => painted(receiver), { timeout: 10_000 }).toBe(true)
		expect(await painted(sender)).toBe(false)
	} finally {
		for (const socket of sockets) socket.terminate()
		await Promise.allSettled([temporary.close(), observer.close()])
	}
})

test('erasure names and revokes the same visitor that the other replicas saw write', async ({ browser }) => {
	const author = await browser.newContext()
	const observer = await browser.newContext()
	const page = await author.newPage()
	const boardPage = await observer.newPage()
	const sockets = []
	try {
		await page.goto(`${origins[0]}/`)
		const cookie = await savedCookie(author)
		const writer = await connect(origins[1], cookie, sockets)
		const identity = await callRpc(writer.ws, 'visitor/myIdentity', [])
		await expect(page.getByTestId('visitor-name')).toHaveText(identity.name)
		const board = await callRpc(writer.ws, 'boards/createBoard', ['Visitor identity across replicas'])
		const note = await callRpc(writer.ws, 'boards/notes/createNote', [
			board.board_id, { content: 'Keep this shared note', x: 120, y: 120, color: '#fef08a' }
		])
		expect(note.creator_name).toBe(identity.name)
		const chatting = await connect(origins[2] ?? origins[0], cookie, sockets)
		expect(await callRpc(chatting.ws, 'demos/chat/sendMessage', ['general', 'A shared message']))
			.toMatchObject({ userId: identity.id, name: identity.name })

		await openForget(page, `${origins[3] ?? origins[0]}/demos/forget`)
		await expect(page.getByTestId('fg-leave-traces')).toBeEnabled()
		expect(await displayedIdentity(page)).toContain(`${identity.name} (${identity.id.slice(0, 8)})`)
		await leaveTraces(page)
		await auditTraces(page, 3)
		const result = await forget(page, 3)
		expect(result.confirmMessage).toContain('This cannot be undone.')
		expect(result.confirmMessage).not.toContain('changes shared demo state for everyone')
		expect(await writer.closed).toMatchObject({ code: 4403, reason: 'session_revoked' })
		expect(await chatting.closed).toMatchObject({ code: 4403, reason: 'session_revoked' })

		await boardPage.goto(`${origins[1]}/board/${board.slug}`)
		await waitForBoardReady(boardPage)
		await expect(boardPage.getByText('Keep this shared note', { exact: true })).toBeVisible()
	} finally {
		for (const socket of sockets) socket.terminate()
		await Promise.allSettled([author.close(), observer.close()])
	}
})
