import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerDiagnosticSocket, reportSocketDiagnostic } from '../../src/lib/server/socket-diagnostics.js'

test('hook failure and invalid-frame diagnostics share socket context without recording input', (t) => {
	const warn = t.mock.method(console, 'warn', () => {})
	const a = { getUserData: () => ({ tenant: 'acme', id: 'secret-user' }) }
	const b = { getUserData: () => ({ tenant: 'unexpected-tenant' }) }
	registerDiagnosticSocket(a, { requestId: 'original-request' })
	registerDiagnosticSocket(b, { requestId: 'other-request' })
	reportSocketDiagnostic('global presence join', a, { name: 'secret-name', code: 'WS_CLOSED' })
	reportSocketDiagnostic('extension message', a, null, true)
	reportSocketDiagnostic('connection registry close hook', b, { code: 'secret-code' })
	const events = warn.mock.calls.map((call) => call.arguments[1])
	assert.equal(events[0].reason, 'socket_closed')
	assert.equal(events[1].event, 'realtime.frame.invalid')
	assert.equal(events[1].connection, events[0].connection)
	assert.match(events[0].request, /^[a-f0-9]{24}$/)
	assert.equal(events[0].tenant, 'acme')
	assert.notEqual(events[2].connection, events[0].connection)
	assert.equal(events[2].tenant, 'unscoped')
	assert.equal(events[2].reason, 'unclassified')
	assert.doesNotMatch(JSON.stringify(events), /original-request|other-request|unexpected-tenant|secret-/)
})

test('ordinary registration is silent and repeated warnings have bounded output', (t) => {
	const warn = t.mock.method(console, 'warn', () => {})
	const ws = { getUserData: () => ({}) }
	registerDiagnosticSocket(ws, {})
	assert.equal(warn.mock.callCount(), 0)
	for (let i = 0; i < 10; i++) reportSocketDiagnostic('cursor snapshot hook', ws, {})
	assert.equal(warn.mock.callCount(), 8)
})
