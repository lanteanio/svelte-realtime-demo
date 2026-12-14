import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseAst } from 'vite'

const DEFERRED_TEARDOWNS = [
	'sessionRenewal.stop',
	'documents.stop',
	'setTenantScopeTracker:null',
	'tenantScopeTracker.stop',
	'sessionRevocation.stop',
	'galleryPresence.stop',
	'aggregateGenerations.destroy',
	'presence.destroy',
	'cursor.destroy',
	'registry.destroy',
	'bus.deactivate',
	'destroyRedisCoordinators',
	'stopLocalHealthServer'
]

function loadShutdownPair(isDev = false) {
	const source = readFileSync(new URL('../../src/hooks.ws.js', import.meta.url), 'utf8')
	const ast = /** @type {any} */ (parseAst(source))
	const body = ast.body.map((n) => (n.type === 'ExportNamedDeclaration' ? n.declaration : n))

	const initDecl = body.find((n) => n?.type === 'FunctionDeclaration' && n.id?.name === 'init')
	const shutdownDecl = body.find((n) => n?.type === 'FunctionDeclaration' && n.id?.name === 'shutdown')
	const disposeDecl = body.find((n) => n?.type === 'FunctionDeclaration' && n.id?.name === 'disposeAfterDrain')
	assert.ok(initDecl && shutdownDecl && disposeDecl, 'hooks.ws.js declares init, shutdown, and disposeAfterDrain')

	const initSrc = source.slice(initDecl.start, initDecl.end)
	assert.match(initSrc, /process\.on\('sveltekit:shutdown',\s*disposeAfterDrain\)/)

	const calls = []
	const track = (name) => () => { calls.push(name) }
	const trackAsync = (name) => async () => { calls.push(name) }

	const deps = {
		process: { off: track('process.off') },
		markDraining: track('markDraining'),
		awaitBestEffort: async (_label, fn) => { await fn() },
		realtimeConfig: { shutdown: trackAsync('realtime.shutdown') },
		visitorErasure: { stop: trackAsync('visitorErasure.stop') },
		erasureCluster: { stop: trackAsync('erasureCluster.stop') },
		leader: { stop: trackAsync('leader.stop') },
		destroyTaskInfrastructure: track('destroyTaskInfrastructure'),
		sessionRenewal: { stop: track('sessionRenewal.stop') },
		documents: { stop: track('documents.stop') },
		setTenantScopeTracker: (v) => calls.push(`setTenantScopeTracker:${v}`),
		tenantScopeTracker: { stop: trackAsync('tenantScopeTracker.stop') },
		sessionRevocation: { stop: trackAsync('sessionRevocation.stop') },
		galleryPresence: { stop: trackAsync('galleryPresence.stop') },
		aggregateGenerations: { destroy: trackAsync('aggregateGenerations.destroy') },
		presence: { destroy: trackAsync('presence.destroy') },
		cursor: { destroy: trackAsync('cursor.destroy') },
		registry: { destroy: trackAsync('registry.destroy') },
		bus: { deactivate: trackAsync('bus.deactivate') },
		destroyRedisCoordinators: trackAsync('destroyRedisCoordinators'),
		stopLocalHealthServer: trackAsync('stopLocalHealthServer')
	}

	const rewriteMeta = (snippet) => snippet.replaceAll('import.meta.env', '__metaEnv')
	const code = `
		const __metaEnv = { DEV: ${Boolean(isDev)} }
		let stopChatRoomRenewal = () => { calls.push('stopChatRoomRenewal') }
		let stopPressureTicker = () => { calls.push('stopPressureTicker') }
		let disposedAfterDrain = false
		${rewriteMeta(source.slice(disposeDecl.start, disposeDecl.end))}
		${rewriteMeta(source.slice(shutdownDecl.start, shutdownDecl.end))}
		return { shutdown, disposeAfterDrain }
	`
	const pair = new Function(...Object.keys(deps), 'calls', code)(...Object.values(deps), calls)
	return { ...pair, calls }
}

test('hooks.ws.js production shutdown stops tasks/leader early and defers WS-close coordinators to sveltekit:shutdown', async () => {
	const { shutdown, disposeAfterDrain, calls } = loadShutdownPair(false)

	// Phase 1: pre-drain shutdown drains realtime, stops task pollers/tickers/leader,
	// and leaves WS-close coordinators alive for WS 1001 close hooks.
	await shutdown({ platform: {}, reason: 'SIGTERM' })
	for (const required of ['markDraining', 'realtime.shutdown', 'destroyTaskInfrastructure', 'stopChatRoomRenewal', 'stopPressureTicker', 'leader.stop']) {
		assert.ok(calls.includes(required), `expected ${required} during pre-drain shutdown`)
	}
	assert.ok(calls.indexOf('realtime.shutdown') < calls.indexOf('destroyTaskInfrastructure'))
	for (const deferred of DEFERRED_TEARDOWNS) {
		assert.equal(calls.includes(deferred), false, `${deferred} must not run before WS close drain`)
	}

	// Phase 2: sveltekit:shutdown tears down coordinators, bus, and cursor once.
	calls.length = 0
	await disposeAfterDrain()
	for (const expected of ['process.off', ...DEFERRED_TEARDOWNS]) {
		assert.ok(calls.includes(expected), `expected ${expected} during disposeAfterDrain`)
	}

	// Idempotent second invocation does not re-destroy anything.
	calls.length = 0
	await disposeAfterDrain()
	assert.deepEqual(calls, ['process.off'])
})

test('hooks.ws.js dev/direct shutdown without a production reason disposes coordinators immediately', async () => {
	const { shutdown, calls } = loadShutdownPair(true)
	await shutdown({ platform: {} })
	for (const expected of ['markDraining', 'realtime.shutdown', 'destroyTaskInfrastructure', ...DEFERRED_TEARDOWNS]) {
		assert.ok(calls.includes(expected), `expected ${expected} during dev/direct shutdown`)
	}
})
