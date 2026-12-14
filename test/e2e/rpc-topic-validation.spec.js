import { test, expect } from '@playwright/test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseAst } from 'vite'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { callRpc } from './ws-rpc.js'
import { connect, visitor } from './visitor-sockets.js'
import { localWorker } from './local-worker.js'

const LIVE_DIR = resolve('src/live')
const HOSTILE_IDS = [
	'bad"id',
	'bad\\id',
	'bad\nid',
	'bad\rid',
	'bad\x00id',
	'bad\uD800id',
	'1"2\\3\r\n\x07'
]
const COMBINED_HOSTILE_ID = '1"2\\3\r\n\x07'

function walkLiveFiles(dir) {
	const out = []
	for (const entry of readdirSync(dir)) {
		const full = resolve(dir, entry)
		const stat = statSync(full)
		if (stat.isDirectory()) out.push(...walkLiveFiles(full))
		else if (/\.js$/.test(entry) && !entry.endsWith('.shared.js') && !entry.endsWith('.test.js')) out.push(full)
	}
	return out.sort()
}

function propertyName(node) {
	if (!node) return null
	if (node.type === 'Identifier') return node.name
	if (node.type === 'Literal' && typeof node.value === 'string') return node.value
	return null
}

function liveCallKind(expr) {
	if (!expr || expr.type !== 'CallExpression') return null
	const { callee } = expr
	if (callee.type === 'Identifier' && callee.name === 'live') return 'rpc'
	if (callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier' && callee.object.name === 'live') {
		return callee.property.name
	}
	return null
}

function objectProp(obj, key) {
	if (!obj || obj.type !== 'ObjectExpression') return null
	return obj.properties.find((p) => p.type === 'Property' && propertyName(p.key) === key) ?? null
}

/**
 * Discover every client-reachable RPC, stream, room sub-stream and room action
 * declared under src/live/. Parsing the live modules directly keeps the sweep
 * current whenever a new handler or room action is added.
 */
function discoverReachableEndpoints() {
	const endpoints = []
	for (const file of walkLiveFiles(LIVE_DIR)) {
		const rel = relative(LIVE_DIR, file).replace(/\\/g, '/').replace(/\.js$/, '')
		const ast = /** @type {any} */ (parseAst(readFileSync(file, 'utf8')))
		for (const node of ast.body) {
			if (node.type !== 'ExportNamedDeclaration' || node.declaration?.type !== 'VariableDeclaration') continue
			for (const decl of node.declaration.declarations) {
				if (decl.id?.type !== 'Identifier') continue
				const name = decl.id.name
				const kind = liveCallKind(decl.init)
				if (!kind) continue
				const base = `${rel}/${name}`
				if (kind === 'cron' || kind === 'effect' || kind === 'webhook' || kind === 'webhooks') continue
				if (kind === 'volatile') {
					endpoints.push({ path: base, volatile: true })
					continue
				}
				if (kind === 'stream' || kind === 'channel' || kind === 'derived' || kind === 'flag') {
					endpoints.push({ path: base, stream: true })
					continue
				}
				if (kind === 'aggregate') {
					const opts = decl.init.arguments[2]
					const windows = objectProp(opts, 'windows')
					if (windows?.value?.type === 'ObjectExpression') {
						for (const prop of windows.value.properties) {
							const w = propertyName(prop.key)
							if (w) endpoints.push({ path: `${base}/__window/${w}`, stream: true })
						}
					} else {
						endpoints.push({ path: base, stream: true })
					}
					continue
				}
				if (kind === 'doc') {
					endpoints.push({ path: `${base}/__doc/sync` })
					endpoints.push({ path: `${base}/__doc/update`, volatile: true })
					endpoints.push({ path: `${base}/__doc/close`, volatile: true })
					continue
				}
				if (kind === 'smooth') {
					endpoints.push({ path: `${base}/__smooth/sync` })
					endpoints.push({ path: `${base}/__smooth/command`, volatile: true })
					endpoints.push({ path: `${base}/__smooth/center`, volatile: true })
					endpoints.push({ path: `${base}/__smooth/shoot`, volatile: true })
					continue
				}
				if (kind === 'room' || kind === 'multiplayer') {
					const cfg = decl.init.arguments[0]
					endpoints.push({ path: `${base}/__data`, stream: true })
					if (objectProp(cfg, 'presence')) endpoints.push({ path: `${base}/__presence`, stream: true })
					if (objectProp(cfg, 'owner')) endpoints.push({ path: `${base}/__owner`, stream: true })
					if (objectProp(cfg, 'cursors')) endpoints.push({ path: `${base}/__cursors`, stream: true })
					if (kind === 'room' && (objectProp(cfg, 'enumerable') || objectProp(cfg, 'meta'))) {
						endpoints.push({ path: `${base}/__rooms`, stream: true })
						endpoints.push({ path: `${base}/__roomsSync` })
					}
					if (kind === 'multiplayer') {
						endpoints.push({ path: `${base}/__cursor/move`, volatile: true })
						endpoints.push({ path: `${base}/__cursor/reportViewport`, volatile: true })
						endpoints.push({ path: `${base}/__presence/update`, volatile: true })
						if (objectProp(cfg, 'reactions')) {
							endpoints.push({ path: `${base}/__reactions`, stream: true })
							endpoints.push({ path: `${base}/__reaction/emit`, volatile: true })
						}
					}
					const actions = objectProp(cfg, 'actions')
					if (actions?.value?.type === 'ObjectExpression') {
						for (const prop of actions.value.properties) {
							const actionName = propertyName(prop.key)
							if (actionName) endpoints.push({ path: `${base}/__action/${actionName}` })
						}
					}
					continue
				}
				endpoints.push({ path: base })
			}
		}
	}
	return endpoints
}

function sendRpcRaw(ws, rpc, args, { timeoutMs = 5_000, stream = false, idempotencyKey = undefined } = {}) {
	return new Promise((resolve, reject) => {
		const id = `e2e-${crypto.randomUUID()}`
		const timer = setTimeout(() => finish(new Error(`${rpc} timed out`)), timeoutMs)
		function cleanup() {
			clearTimeout(timer)
			ws.off('message', onMessage)
			ws.off('close', onClose)
		}
		function finish(error, value) {
			cleanup()
			if (error) reject(error)
			else resolve(value)
		}
		function onClose() {
			finish(new Error(`${rpc} socket closed before its response`))
		}
		function onMessage(raw) {
			let envelope
			try { envelope = JSON.parse(raw.toString()) } catch { return }
			if (envelope?.topic !== '__rpc' || envelope.event !== id) return
			finish(null, envelope.data ?? {})
		}
		ws.on('message', onMessage)
		ws.once('close', onClose)
		ws.send(JSON.stringify({ rpc, id, args, idempotencyKey, ...(stream ? { stream: true } : {}) }), (error) => {
			if (error) finish(error)
		})
	})
}

function isolatedRedisUrl(raw) {
	if (!raw) return raw
	const url = new URL(raw)
	const current = Number.parseInt(url.pathname.replace(/^\//, ''), 10)
	url.pathname = current === 1 ? '/2' : '/1'
	return url.href
}

test.describe('topic id validation over live WebSockets', () => {
	test('chat and lobby reject ids with quotes, backslashes, or control characters for anonymous and session sockets', async ({ playwright, baseURL }) => {
		const sockets = []
		try {
			const anonymous = await connect(baseURL, '', sockets)
			const session = await connect(baseURL, await visitor(playwright, baseURL, { org: 'acme' }), sockets)

			for (const [label, conn] of [['anonymous', anonymous], ['session', session]]) {
				for (const badId of HOSTILE_IDS) {
					await expect(
						callRpc(conn.ws, 'demos/chat/sendMessage', [badId, 'hello'], { idempotencyKey: crypto.randomUUID() }),
						`${label} chat sendMessage ${JSON.stringify(badId)}`
					).rejects.toMatchObject({ code: 'VALIDATION' })
					await expect(
						callRpc(conn.ws, 'demos/chat/chat/__data', [badId], { stream: true }),
						`${label} chat __data ${JSON.stringify(badId)}`
					).rejects.toMatchObject({ code: 'VALIDATION' })
					await expect(
						callRpc(conn.ws, 'demos/chat/chat/__presence', [badId], { stream: true }),
						`${label} chat __presence ${JSON.stringify(badId)}`
					).rejects.toMatchObject({ code: 'VALIDATION' })

					await expect(
						callRpc(conn.ws, 'demos/lobbies/lobby/__action/say', [badId, 'hello']),
						`${label} lobby say ${JSON.stringify(badId)}`
					).rejects.toMatchObject({ code: 'VALIDATION' })
					await expect(
						callRpc(conn.ws, 'demos/lobbies/lobby/__action/closeTable', [badId]),
						`${label} lobby closeTable ${JSON.stringify(badId)}`
					).rejects.toMatchObject({ code: 'VALIDATION' })
					await expect(
						callRpc(conn.ws, 'demos/lobbies/lobby/__data', [badId], { stream: true }),
						`${label} lobby __data ${JSON.stringify(badId)}`
					).rejects.toMatchObject({ code: 'VALIDATION' })
					await expect(
						callRpc(conn.ws, 'demos/lobbies/lobby/__presence', [badId], { stream: true }),
						`${label} lobby __presence ${JSON.stringify(badId)}`
					).rejects.toMatchObject({ code: 'VALIDATION' })
					await expect(
						callRpc(conn.ws, 'demos/lobbies/lobby/__owner', [badId], { stream: true }),
						`${label} lobby __owner ${JSON.stringify(badId)}`
					).rejects.toMatchObject({ code: 'VALIDATION' })
				}
			}

			for (const badTable of ['', 'abc', '-1', '01', '1.5', '56800235584', '999999999999']) {
				await expect(
					callRpc(anonymous.ws, 'demos/lobbies/lobby/__action/say', [badTable, 'hello']),
					`lobby say ${JSON.stringify(badTable)}`
				).rejects.toMatchObject({ code: 'VALIDATION' })
			}

			// Allow deferred publish queues/timers to flush, then confirm the
			// server still handles valid chat and lobby calls.
			await delay(150)
			const identity = await callRpc(session.ws, 'visitor/myIdentity', [])
			expect(identity?.id).toBeTruthy()
			const validRoom = `safe-room-${Date.now()}`
			const msg = await callRpc(session.ws, 'demos/chat/sendMessage', [validRoom, 'still-alive'], { idempotencyKey: crypto.randomUUID() })
			expect(msg?.text).toBe('still-alive')
			const validTable = String(100_000 + (Date.now() % 800_000))
			await callRpc(session.ws, 'demos/lobbies/lobby/__data', [validTable], { stream: true })
			await callRpc(session.ws, 'demos/lobbies/lobby/__owner', [validTable], { stream: true })
			await callRpc(session.ws, 'demos/lobbies/lobby/__action/say', [validTable, 'still-alive'])
		} finally {
			for (const ws of sockets) ws.terminate()
		}
	})

	test('every reachable RPC, stream and room action survives a hostile topic id over a real socket', async ({ playwright }) => {
		test.skip(!process.env.LOCAL_E2E_BUILD, 'runs against an isolated local production build so sweep writes cannot pollute shared state')
		const endpoints = discoverReachableEndpoints()
		expect(endpoints.length).toBeGreaterThan(50)
		expect(endpoints.some((e) => e.path === 'demos/chat/sendMessage')).toBe(true)
		expect(endpoints.some((e) => e.path === 'demos/lobbies/lobby/__action/say')).toBe(true)
		expect(endpoints.some((e) => e.path === 'demos/lobbies/lobby/__action/closeTable')).toBe(true)

		// Isolated worker (in-memory DB, Redis logical DB 1) so mutations made
		// by non-topic RPCs during the sweep never leak into other main-suite tests.
		const sweepRedisUrl = isolatedRedisUrl(process.env.REDIS_URL)
		const worker = await localWorker({
			env: {
				DATABASE_URL: '',
				REDIS_URL: sweepRedisUrl
			}
		})
		const sockets = []
		try {
			const canary = await connect(worker.origin, await visitor(playwright, worker.origin, { org: 'acme' }), sockets)
			let canaryClosed = false
			canary.ws.once('close', () => { canaryClosed = true })

			let caller = await connect(worker.origin, await visitor(playwright, worker.origin, { org: 'acme' }), sockets)
			let callsOnCaller = 0

			for (const ep of endpoints) {
				const isolate = ep.path === 'demos/forget/forgetMe'
				if (isolate || callsOnCaller >= 35) {
					caller = await connect(worker.origin, await visitor(playwright, worker.origin, { org: 'acme' }), sockets)
					callsOnCaller = 0
				}

				const args = [COMBINED_HOSTILE_ID, 'probe-message']
				if (ep.volatile) {
					caller.ws.send(JSON.stringify({ rpc: ep.path, args }))
					continue
				}
				callsOnCaller++
				const reply = await sendRpcRaw(caller.ws, ep.path, args, {
					stream: Boolean(ep.stream),
					idempotencyKey: crypto.randomUUID(),
					timeoutMs: 5_000
				})
				expect(reply.code, `${ep.path} must not be masked by RATE_LIMITED`).not.toBe('RATE_LIMITED')
				expect(reply.code, `${ep.path} must not fail with INTERNAL_ERROR on hostile id`).not.toBe('INTERNAL_ERROR')
				expect(
					reply.code === 'NOT_FOUND' && reply.error === 'Not found',
					`${ep.path} must resolve to a registered handler`
				).toBe(false)
				if (isolate) {
					caller = await connect(worker.origin, await visitor(playwright, worker.origin, { org: 'acme' }), sockets)
					callsOnCaller = 0
				}
			}

			// Also exercise raw unhandled extension frames with a hostile topic.
			for (const frame of [
				{ type: 'cursor', topic: COMBINED_HOSTILE_ID, data: { x: 1, y: 2 } },
				{ type: 'cursor-viewport', topic: COMBINED_HOSTILE_ID, rect: { x: 0, y: 0, w: 100, h: 100 } },
				{ type: 'cursor-snapshot', topic: COMBINED_HOSTILE_ID },
				{ type: 'presence-snapshot', topic: COMBINED_HOSTILE_ID },
				{ type: 'presence-update', topic: COMBINED_HOSTILE_ID, fields: { status: 'x' } }
			]) {
				canary.ws.send(JSON.stringify(frame))
			}

			await delay(250)
			expect(worker.isAlive(), 'isolated worker stayed running across every hostile RPC and room action').toBe(true)
			expect(canaryClosed, 'canary socket stayed open across the entire sweep').toBe(false)
			const alive = await callRpc(canary.ws, 'visitor/myIdentity', [])
			expect(alive?.id).toBeTruthy()
		} finally {
			for (const ws of sockets) ws.terminate()
			await worker.stop()
			if (sweepRedisUrl) {
				const client = createRedisClient({ url: sweepRedisUrl })
				try { await client.redis.flushdb() } finally { await client.redis.quit().catch(() => {}) }
			}
		}
	})
})
