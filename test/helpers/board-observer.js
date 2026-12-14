import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseAst } from 'vite'
import { live, LiveError, unsubscribe, close, realtime } from 'svelte-realtime/server'
import { isRedisAdmissionUnavailable, REDIS_BREAKER_RESET_MS } from '../../src/lib/server/redis-breakers.js'
import { validateBoardId } from '../../src/lib/server/validate.js'
import { TOPICS } from '../../src/lib/server/topics.js'
import { createBoardPresenceLifecycle, isBoardDataTopic, usesExplicitBoardPresenceLifecycle } from '../../src/lib/server/board-presence.js'
import { DOCUMENT_FEEDBACK } from '../../src/lib/document-feedback.js'
import { documentPage } from '../../src/lib/server/document-limits.js'
import { isHighCeilingBoardRpc, isPerFrameRpc } from '../../src/lib/server/rpc-limits.js'
import { createBoardExistenceCache } from '../../src/lib/server/board-existence-cache.js'
import { requireSubscribeHooks, topicDenial } from '../../src/lib/server/subscribe-hooks.js'
import { createSessionRevocation, sessionOf } from '../../src/lib/server/session-revocation.js'
import { createSessionRenewal } from '../../src/lib/server/session-renewal.js'

export const BOARD_ID = '12345678-1234-1234-1234-123456789abc'

/**
 * A real revocation instance for the extracted hooks. Its Redis is never
 * reached unless a test revokes through it with a stand-in of its own.
 */
export function localRevocation(overrides = {}) {
	return createSessionRevocation({
		redis: { redis: { xadd: async () => '0-1' }, duplicate() { throw new Error('no stream reader in unit tests') } },
		streamKey: 'test:identity-revocations',
		revokeSession: async () => 1,
		...overrides
	})
}

// Load the real declaration without starting the app's database clients.
export function boardStreams(presence, cursor, getBoard) {
	const source = readFileSync(new URL('../../src/live/boards/cursors.js', import.meta.url), 'utf8')
	const nodes = (/** @type {any} */ (parseAst(source))).body
	const names = nodes.filter((node) => node.type === 'ExportNamedDeclaration')
		.map((node) => node.declaration?.declarations?.[0]?.id.name)
	assert.ok(names.includes('observeBoard') && names.includes('participateBoard'), 'the board has both managed roles')
	const body = nodes.filter((node) => node.type !== 'ImportDeclaration').map((node) => {
		const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : node
		return source.slice(declaration.start, declaration.end)
	}).join('\n')
	const boardExistence = createBoardExistenceCache(getBoard)
	return new Function('live', 'LiveError', 'TOPICS', 'validateBoardId', 'presence', 'cursor', 'boardExistence', 'createBoardPresenceLifecycle',
		`${body}; return { observeBoard, participateBoard }`)(
		live, LiveError, TOPICS, validateBoardId, presence, cursor, boardExistence, createBoardPresenceLifecycle)
}

export function boardBeforeExecute(
	limiter,
	sessionRevocation = localRevocation(),
	sourceLimiter = { consume: async () => ({ allowed: true, resetMs: 0 }) },
	documentLimiter = { consume: async (_socket, _bytes) => ({ allowed: true, resetMs: 0 }) },
	documentSourceLimiter = { consume: async (_socket, _bytes) => ({ allowed: true, resetMs: 0 }) },
	highCeilingLimiter = { consume: async () => ({ allowed: true, resetMs: 0 }) },
	highCeilingSourceLimiter = { consume: async () => ({ allowed: true, resetMs: 0 }) }
) {
	const source = readFileSync(new URL('../../src/hooks.ws.js', import.meta.url), 'utf8')
	const nodes = (/** @type {any} */ (parseAst(source))).body
	const message = nodes.find((node) => node.type === 'ExportNamedDeclaration'
		&& node.declaration?.declarations?.[0]?.id.name === 'message')?.declaration.declarations[0].init
	const hook = message.arguments[0].properties.find((property) => property.key.name === 'beforeExecute')
	return new Function('documentPage', 'documentLimiter', 'documentSourceLimiter', 'documents', 'DOCUMENT_FEEDBACK', 'limiter', 'sourceLimiter', 'highCeilingLimiter', 'highCeilingSourceLimiter', 'isHighCeilingBoardRpc', 'isPerFrameRpc', 'LiveError', 'sessionRevocation',
		'isRedisAdmissionUnavailable', 'REDIS_BREAKER_RESET_MS', `return ({${source.slice(hook.start, hook.end)}}).beforeExecute`)(
		documentPage, documentLimiter, documentSourceLimiter, { sync() {}, release() {} }, DOCUMENT_FEEDBACK, limiter, sourceLimiter, highCeilingLimiter, highCeilingSourceLimiter, isHighCeilingBoardRpc, isPerFrameRpc, LiveError, sessionRevocation, isRedisAdmissionUnavailable, REDIS_BREAKER_RESET_MS)
}

/**
 * Run the app's adapter hooks without its boot-time infrastructure.
 *
 * The subscribe gates and the unsubscribe and close hooks are the
 * declarations in src/hooks.ws.js, deciding with the real topicDenial from
 * src/lib/server/subscribe-hooks.js. The gates are wrapped by
 * realtime() with the tenant resolver the caller passes, and the result goes
 * through the same requireSubscribeHooks check. How hooks.ws.js itself wires
 * them is covered by the e2e tests that run tenant sessions.
 */
export function boardHooks(presence, cursor, tenant, sessionRevocation = localRevocation()) {
	const source = readFileSync(new URL('../../src/hooks.ws.js', import.meta.url), 'utf8')
	const nodes = (/** @type {any} */ (parseAst(source))).body
	const declared = (name) => nodes.map((node) => node.type === 'ExportNamedDeclaration' ? node.declaration : node)
		.find((node) => (node?.type === 'FunctionDeclaration' && node.id?.name === name)
			|| (node?.type === 'VariableDeclaration' && node.declarations.some((d) => d.id?.name === name)))
	const bodies = ['denialFor', 'joinPlugins', 'subscribeGate', 'subscribeBatchGate', 'unsubscribe'].map((name) => {
		const declaration = declared(name)
		assert.ok(declaration, `the app declares ${name}`)
		return source.slice(declaration.start, declaration.end)
	}).join('\n')
	const closeDeclaration = nodes.find((node) => node.type === 'ExportNamedDeclaration'
		&& node.declaration?.declarations?.[0]?.id.name === 'close')?.declaration
	assert.ok(closeDeclaration, 'the app exports its close lifecycle')
	const sessionRenewal = createSessionRenewal({ lookup: async () => null, expire() {} })
	const app = new Function('presence', 'cursor', 'usesExplicitBoardPresenceLifecycle', 'isBoardDataTopic', 'topicDenial', 'sessionRevocation', 'realtimeUnsubscribe', 'bestEffort',
		'connectionMetricsHook', 'metrics', 'pushHooks', 'registry', 'chaosOnClose', 'sourceCapacity', 'sessionRenewal', 'sessionOf', 'tenantScopeTracker', 'galleryPresence', 'documents',
		`${bodies}; ${source.slice(closeDeclaration.start, closeDeclaration.end)}; return { subscribeGate, subscribeBatchGate, unsubscribe, close }`)(
		presence, cursor, usesExplicitBoardPresenceLifecycle, isBoardDataTopic, topicDenial, sessionRevocation, unsubscribe, (_label, operation) => {
			const result = operation()
			if (result?.catch) result.catch(() => {})
		}, (_metrics, handler) => handler, {}, { close }, { hooks: { close() {} } }, () => {},
		{ close: () => true }, sessionRenewal, sessionOf, { close() {} }, { close() {} }, { close() {} }) // These fixtures exercise sockets that passed admission.
	const hooks = requireSubscribeHooks(realtime({ tenant, subscribe: app.subscribeGate, subscribeBatch: app.subscribeBatchGate }))
	const platform = { authorizeWireSubscribe: () => 'strict' }
	return {
		subscribe: (ws, topic, ctx) => hooks.subscribe(ws, topic, { platform, ...ctx }),
		subscribeBatch: (ws, topics, ctx) => hooks.subscribeBatch(ws, topics, { platform, ...ctx }),
		unsubscribe: app.unsubscribe,
		close: app.close
	}
}
