import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { storageSnapshot } from '../../src/lib/server/redis-breakers.js'
import { createSnapshotLimiter } from '../../src/lib/server/snapshot-limiter.js'
import { registerDiagnosticSocket, reportSocketDiagnostic } from '../../src/lib/server/socket-diagnostics.js'

// Replay accepted connections in process, with only the gallery membership
// dependency failing. Keep registration and warning dispatch in the real hook.
function extractOpen(galleryPresence) {
	const source = readFileSync(new URL('../../src/hooks.ws.js', import.meta.url), 'utf8')
	const ast = /** @type {any} */ (parseAst(source))
	const body = ast.body.map(node => node.type === 'ExportNamedDeclaration' ? node.declaration : node)
		.filter(node => node?.type === 'FunctionDeclaration' && ['bestEffort', 'open'].includes(node.id?.name))
		.map(node => source.slice(node.start, node.end)).join('\n')
	const hooks = { open() {} }
	const deps = {
		registerDiagnosticSocket, reportSocketDiagnostic, storageSnapshot, galleryPresence, sourceCapacityRefusal: Symbol(),
		sourceCapacity: { open: () => true }, env: {}, sourceAddressBucket() {},
		sessionRevocation: { track: () => true }, sessionRenewal: { track() {} }, sessionOf() {},
		tenantScopeTracker: hooks, bus: { hooks }, realtimeConfig: hooks, registry: { hooks }
	}
	return new Function(...Object.keys(deps), body + '\nreturn open')(...Object.values(deps))
}

function extractOnUnhandled(deps) {
	const source = readFileSync(new URL('../../src/hooks.ws.js', import.meta.url), 'utf8')
	const ast = /** @type {any} */ (parseAst(source))
	const messageDecl = ast.body.find((node) => node.type === 'ExportNamedDeclaration'
		&& node.declaration?.declarations?.[0]?.id?.name === 'message')
	const onUnhandledProp = messageDecl.declaration.declarations[0].init.arguments[0].properties
		.find((prop) => prop.key?.name === 'onUnhandled')
	const observeDecl = ast.body.find((node) => node.type === 'FunctionDeclaration' && node.id?.name === 'observeAsync')
	assert.ok(onUnhandledProp && observeDecl, 'hooks.ws.js declares onUnhandled and observeAsync')
	const code = `
		const _unhandledDecoder = new TextDecoder()
		const _cursorMsgCtx = { data: null, platform: null }
		const _presenceMsgCtx = { data: null, platform: null }
		${source.slice(observeDecl.start, observeDecl.end)}
		return ({ ${source.slice(onUnhandledProp.start, onUnhandledProp.end)} }).onUnhandled
	`
	return new Function('sessionRevocation', 'reportSocketDiagnostic', 'cursor', 'presence', 'snapshotLimiter', code)(
		deps.sessionRevocation, deps.reportSocketDiagnostic, deps.cursor, deps.presence, deps.snapshotLimiter ?? createSnapshotLimiter()
	)
}

function encodeFrame(obj) {
	const bytes = new TextEncoder().encode(JSON.stringify(obj))
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

test('four presence failures and a missing message type correlate to their accepted sockets without logging input', t => {
	const warn = t.mock.method(console, 'warn', () => {})
	const enter = extractOpen({
		open(ws) {
			if (ws.fail) throw Object.assign(new Error('private-error'), { code: 'WS_CLOSED' })
		}
	})
	const onUnhandled = extractOnUnhandled({
		sessionRevocation: { refuses: () => false }, reportSocketDiagnostic,
		cursor: { hooks: { message() {} } }, presence: { hooks: { message() {} } }
	})
	function connect(index, fail) {
		const sent = []
		const ws = { fail, send: frame => sent.push(frame), getUserData: () => ({ id: 'private-user-' + index, tenant: index === 2 ? 'acme' : 'private-tenant' }) }
		const platform = { requestId: 'private-request-' + index }
		enter(ws, { platform })
		assert.deepEqual(sent, [storageSnapshot()])
		return frame => onUnhandled(ws, encodeFrame(frame), platform)
	}
	const normal = connect(0, false)
	normal({ type: 'cursor', topic: 'private-topic' })
	normal({ type: 'presence-update', topic: 'private-topic' })
	assert.equal(warn.mock.callCount(), 0)
	const connections = [1, 2, 3, 4].map(index => connect(index, true))
	connections[1]({ action: 'subscribe', topic: 'private-topic' })
	const warnings = warn.mock.calls.map(call => call.arguments[1])
	assert.equal(warnings.length, 5)
	const joins = warnings.slice(0, 4)
	for (const entry of joins) {
		assert.equal(entry.operation, 'gallery presence open hook')
		assert.equal(entry.event, 'realtime.hook.failure')
		assert.equal(entry.reason, 'socket_closed')
		assert.match(entry.request, /^[a-f0-9]{24}$/)
	}
	assert.equal(new Set(joins.map(entry => entry.connection)).size, 4)
	assert.equal(new Set(joins.map(entry => entry.request)).size, 4)
	const invalid = warnings[4]
	assert.equal(invalid.event, 'realtime.frame.invalid')
	assert.equal(invalid.reason, 'missing_message_type')
	assert.equal(invalid.tenant, 'acme')
	assert.equal(invalid.request, joins[1].request)
	assert.equal(invalid.connection, joins[1].connection)
	assert.doesNotMatch(JSON.stringify(warn.mock.calls.map(call => call.arguments)), /private-|subscribe/)
})

test('onUnhandled routes cursor, viewport, snapshot, and presence frames directly without cross-plugin dispatch', async () => {
	const events = []
	const diagnostics = []
	const cursorCtxRefs = []
	const onUnhandled = extractOnUnhandled({
		sessionRevocation: { refuses: () => false },
		reportSocketDiagnostic: (...args) => diagnostics.push(args),
		cursor: {
			hooks: {
				message(ws, ctx) {
					cursorCtxRefs.push(ctx)
					events.push(['cursor.message', ctx.data.type, ctx.data.topic, ctx.platform])
				}
			},
			snapshot(ws, topic, platform) {
				events.push(['cursor.snapshot', topic, platform])
				return Promise.resolve()
			}
		},
		presence: {
			hooks: {
				message(ws, ctx) {
					events.push(['presence.message', ctx.data.type, ctx.data.topic])
				}
			},
			sync(ws, topic, platform) {
				events.push(['presence.sync', topic, platform])
				return Promise.resolve()
			}
		}
	})

	const ws = { id: 'ws-1' }
	const platform = { id: 'platform-1' }

	onUnhandled(ws, encodeFrame({ type: 'cursor', topic: 'board:1', data: { x: 10, y: 20 } }), platform)
	onUnhandled(ws, encodeFrame({ type: 'cursor-viewport', topic: 'board:1', rect: { x: 0, y: 0, w: 800, h: 600 } }), platform)
	onUnhandled(ws, encodeFrame({ type: 'cursor-snapshot', topic: 'board:1' }), platform)
	onUnhandled(ws, encodeFrame({ type: 'presence-snapshot', topic: 'board:1' }), platform)
	onUnhandled(ws, encodeFrame({ type: 'presence-update', topic: 'board:1', fields: { status: 'away' } }), platform)
	onUnhandled(ws, encodeFrame({ type: 'unknown-control' }), platform)

	assert.deepEqual(events, [
		['cursor.message', 'cursor', 'board:1', platform],
		['cursor.message', 'cursor-viewport', 'board:1', platform],
		['cursor.snapshot', 'board:1', platform],
		['presence.sync', 'board:1', platform],
		['presence.message', 'presence-update', 'board:1']
	])
	assert.equal(cursorCtxRefs[0], cursorCtxRefs[1], 'cursor hot path reuses scratch envelope without per-frame object allocation')
	assert.equal(cursorCtxRefs[0].data, null, 'scratch envelope clears references after dispatch')
	assert.equal(cursorCtxRefs[0].platform, null)
	assert.equal(diagnostics.length, 0)

	// Missing type reports socket diagnostic; revoked sockets drop silently.
	onUnhandled(ws, encodeFrame({ hello: 'no-type' }), platform)
	assert.equal(diagnostics.length, 1)
	assert.equal(diagnostics[0][0], 'extension message')

	const revoked = extractOnUnhandled({
		sessionRevocation: { refuses: () => true },
		reportSocketDiagnostic: () => assert.fail('revoked socket must not log diagnostics'),
		cursor: { hooks: { message: () => assert.fail('revoked socket must not dispatch cursor') } },
		presence: { hooks: { message: () => assert.fail('revoked socket must not dispatch presence') } }
	})
	revoked(ws, encodeFrame({ type: 'cursor', topic: 'board:1', data: { x: 1, y: 2 } }), platform)
})
