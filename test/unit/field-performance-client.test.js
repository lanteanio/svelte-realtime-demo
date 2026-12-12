import assert from 'node:assert/strict'
import test from 'node:test'
import { collectFieldPerformance, fieldPerformanceConnection, fieldPerformanceDevice } from '../../src/lib/field-performance.js'

function browserFixture() {
	const observers = new Map()
	const listeners = new Map()
	const beacons = []
	class PerformanceObserver {
		static supportedEntryTypes = ['largest-contentful-paint', 'event', 'layout-shift']
		pending = []
		constructor(callback) { this.callback = callback }
		observe({ type }) { observers.set(type, this) }
		takeRecords() { return this.pending.splice(0) }
		disconnect() {}
	}
	const document = {
		visibilityState: 'visible',
		addEventListener(name, callback) { listeners.set(name, callback) },
		removeEventListener(name) { listeners.delete(name) }
	}
	const window = {
		document, PerformanceObserver, innerWidth: 390,
		matchMedia: () => ({ matches: true }),
		addEventListener(name, callback) { listeners.set(name, callback) },
		removeEventListener(name) { listeners.delete(name) },
		navigator: { connection: { effectiveType: '4g' } },
		fetch: async (endpoint, options) => { beacons.push({ endpoint, ...options }) }
	}
	return {
		window, beacons, listeners,
		queue(type, entry) { observers.get(type).pending.push(entry) },
		emit(type, entries) { observers.get(type).callback({ getEntries: () => entries }) },
		hide() { document.visibilityState = 'hidden'; listeners.get('visibilitychange')() }
	}
}

test('device and connection labels are bounded and never inferred from identity', () => {
	assert.equal(fieldPerformanceDevice({}, { innerWidth: 390, matchMedia: () => ({ matches: true }) }), 'mobile')
	assert.equal(fieldPerformanceDevice({}, { innerWidth: 900, matchMedia: () => ({ matches: true }) }), 'tablet')
	assert.equal(fieldPerformanceDevice({}, { innerWidth: 900, matchMedia: () => ({ matches: false }) }), 'desktop')
	assert.equal(fieldPerformanceConnection({ connection: { effectiveType: '3g' } }), '3g')
	assert.equal(fieldPerformanceConnection({ connection: { effectiveType: '5g' } }), 'unknown')
})

test('the collector sends one aggregate-only navigation sample', async () => {
	const fixture = browserFixture()
	const cleanup = collectFieldPerformance(fixture.window)
	fixture.emit('largest-contentful-paint', [{ startTime: 900.4 }, { startTime: 1100.6 }])
	fixture.emit('layout-shift', [{ startTime: 0, value: 0.02 }, { startTime: 100, value: 0.2, hadRecentInput: true }, { startTime: 200, value: 0.02 }])
	fixture.emit('event', [{ interactionId: 0, duration: 200 }, { interactionId: 7, duration: 80 }, { interactionId: 8, duration: 120 }])
	fixture.hide()
	fixture.hide()
	assert.equal(fixture.beacons.length, 1)
	const [request] = fixture.beacons
	assert.equal(request.endpoint, '/api/field-performance')
	assert.equal(request.mode, 'same-origin')
	assert.equal(request.credentials, 'omit')
	assert.equal(request.referrerPolicy, 'no-referrer')
	assert.equal(request.redirect, 'error')
	assert.equal(request.keepalive, true)
	const body = JSON.parse(request.body)
	assert.deepEqual(body, {
		schemaVersion: 1,
		device: 'mobile', connection: '4g',
		metrics: {
			lcp: { eligible: true, value: 1100.6 },
			inp: { eligible: true, value: 120 },
			cls: { eligible: true, value: 0.04 }
		}
	})
	cleanup()
	assert.equal(fixture.listeners.size, 0)
})

test('CLS uses the largest burst and drains pending samples on hide', () => {
	const fixture = browserFixture()
	collectFieldPerformance(fixture.window)
	fixture.emit('layout-shift', [
		{ startTime: 100, value: 0.03 },
		{ startTime: 1100, value: 0.04 },
		{ startTime: 1500, value: 0.15, hadRecentInput: true },
		...Array.from({ length: 5 }, (_, i) => ({ startTime: 2000 + i * 900, value: 0.01 }))
	])
	fixture.queue('layout-shift', { startTime: 6200, value: 0.08 })
	fixture.queue('largest-contentful-paint', { startTime: 2134 })
	fixture.hide()
	const { cls, lcp } = JSON.parse(fixture.beacons[0].body).metrics
	assert.ok(Math.abs(cls.value - 0.09) < 1e-10)
	assert.equal(lcp.value, 2134)
})

test('a document hidden at collector startup contributes no sample', () => {
	const fixture = browserFixture()
	fixture.window.document.visibilityState = 'hidden'
	collectFieldPerformance(fixture.window)()
	assert.equal(fixture.listeners.size, 0)
	assert.equal(fixture.beacons.length, 0)
})

test('values just above bucket boundaries remain above them until aggregation', () => {
	const fixture = browserFixture()
	collectFieldPerformance(fixture.window)
	fixture.emit('largest-contentful-paint', [{ startTime: 2500.4 }])
	fixture.emit('layout-shift', [{ startTime: 100, value: 0.1004 }])
	fixture.hide()
	const { cls, lcp } = JSON.parse(fixture.beacons[0].body).metrics
	assert.equal(cls.value, 0.1004)
	assert.equal(lcp.value, 2500.4)
})

test('INP ranks distinct interactions including fast interactions in the browser count', () => {
	for (const [interactionCount, expected] of [[49, 400], [50, 80], [100, null]]) {
		const fixture = browserFixture()
		fixture.window.performance = { interactionCount }
		collectFieldPerformance(fixture.window)
		fixture.emit('event', [{ interactionId: 7, duration: 400 }, { interactionId: 7, duration: 320 }])
		fixture.queue('event', { interactionId: 12, duration: 80 })
		fixture.hide()
		assert.deepEqual(JSON.parse(fixture.beacons[0].body).metrics.inp, { eligible: true, value: expected })
	}
})

test('a browser ignoring unsupported entry types does not contribute a zero', () => {
	const fixture = browserFixture()
	fixture.window.PerformanceObserver.supportedEntryTypes = ['largest-contentful-paint']
	collectFieldPerformance(fixture.window)
	fixture.hide()
	const { cls, inp } = JSON.parse(fixture.beacons[0].body).metrics
	assert.deepEqual(cls, { eligible: false, value: null })
	assert.deepEqual(inp, { eligible: false, value: null })
})

test('an interaction ranking beyond the local memory limit stays missing', () => {
	const fixture = browserFixture()
	collectFieldPerformance(fixture.window)
	fixture.emit('event', Array.from({ length: 1025 }, (_, i) => ({ interactionId: i + 1, duration: 80 })))
	fixture.hide()
	assert.deepEqual(JSON.parse(fixture.beacons[0].body).metrics.inp, { eligible: true, value: null })
})

test('no interaction makes INP ineligible and unsupported metrics stay null', async () => {
	const fixture = browserFixture()
	collectFieldPerformance(fixture.window)
	fixture.hide()
	const body = JSON.parse(fixture.beacons[0].body)
	assert.deepEqual(body.metrics.inp, { eligible: false, value: null })
	assert.deepEqual(body.metrics.lcp, { eligible: true, value: null })
	assert.deepEqual(body.metrics.cls, { eligible: true, value: 0 })
})

test('pagehide sends even before the document becomes hidden', async () => {
	const fixture = browserFixture()
	collectFieldPerformance(fixture.window)
	fixture.listeners.get('pagehide')({ type: 'pagehide' })
	assert.equal(fixture.beacons.length, 1)
})
