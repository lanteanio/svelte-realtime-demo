import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseAst } from 'vite'

test('hooks.ws.js defers coordinator, bus, and cursor teardown to sveltekit:shutdown after WS close drain', async () => {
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

	const code = `
		let stopChatRoomRenewal = () => { calls.push('stopChatRoomRenewal') }
		let stopPressureTicker = () => { calls.push('stopPressureTicker') }
		let disposedAfterDrain = false
		${source.slice(disposeDecl.start, disposeDecl.end)}
		${source.slice(shutdownDecl.start, shutdownDecl.end)}
		return { shutdown, disposeAfterDrain }
	`
	const { shutdown, disposeAfterDrain } = new Function(...Object.keys(deps), 'calls', code)(...Object.values(deps), calls)

	// Phase 1: hooks.ws.shutdown must drain realtime + background tickers/leader,
	// leaving WS-close coordinators intact.
	await shutdown({ platform: {} })
	assert.deepEqual(calls, [
		'markDraining',
		'realtime.shutdown',
		'stopChatRoomRenewal',
		'stopPressureTicker',
		'leader.stop'
	])

	// Phase 2: sveltekit:shutdown tears down coordinators, bus, and cursor once.
	calls.length = 0
	await disposeAfterDrain()
	for (const expected of [
		'process.off',
		'destroyTaskInfrastructure',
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
	]) {
		assert.ok(calls.includes(expected), `expected ${expected} during disposeAfterDrain`)
	}

	// Idempotent second invocation does not re-destroy anything.
	calls.length = 0
	await disposeAfterDrain()
	assert.deepEqual(calls, ['process.off'])
})
