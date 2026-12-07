import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'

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
	return new Function('sessionRevocation', 'reportSocketDiagnostic', 'cursor', 'presence', code)(
		deps.sessionRevocation, deps.reportSocketDiagnostic, deps.cursor, deps.presence
	)
}

function encodeFrame(obj) {
	const bytes = new TextEncoder().encode(JSON.stringify(obj))
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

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
