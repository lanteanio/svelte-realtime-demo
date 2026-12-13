import assert from 'node:assert/strict'
import { test } from 'node:test'
import { degradationPolicy, REDIS_BREAKER_RESET_MS, storageSnapshot } from '../../src/lib/server/redis-breakers.js'
import { orderRpc, resetRpc, serviceNotice, unavailable } from '../../src/lib/service-notice.js'

const initial = { active: false, text: '' }
const up = { active: false, mitigation: null, recovery: null }
const down = { active: true, mitigation: null, recovery: null }

test('only a healthy worker resumes checkout when a socket opens', () => {
	for (const state of /** @type {const} */ (['broken', 'probing'])) {
		const frame = JSON.parse(storageSnapshot(state))
		assert.equal(frame.topic, '__realtime')
		assert.equal(frame.event, 'degraded')
		assert.deepEqual(frame.data.mitigation.rpcs, [orderRpc, resetRpc])
	}
	const restored = JSON.parse(storageSnapshot('healthy'))
	assert.equal(restored.event, 'recovered')
	assert.equal(restored.data.recovery.messageKey, 'demo.storage.restored')
})

test('only an outage starts a retry window and only recovery ends it', () => {
	const policy = degradationPolicy.onDegraded({ from: 'closed', to: 'open' })
	assert.equal(policy?.jitterMs, 0)
	const detail = { ...down, mitigation: policy.mitigation }
	const start = Date.UTC(2026, 11, 12, 12)
	const deadline = new Date(start + REDIS_BREAKER_RESET_MS).toLocaleTimeString()
	assert.equal(serviceNotice(initial, up), initial)
	const notice = serviceNotice(initial, detail, start)
	assert.equal(notice.text, `Real-time updates paused because shared storage is unavailable. Check again after ${deadline}.`)
	assert.equal(serviceNotice(notice, detail, start + 90000), notice)
	assert.equal(unavailable(detail, orderRpc), true)
	assert.equal(unavailable(detail, resetRpc), true)
	assert.equal(unavailable(detail, 'unrelated'), false)
	const restored = serviceNotice(notice, up)
	assert.equal(serviceNotice(restored, up), restored)
	assert.equal(unavailable(up, orderRpc), false)
	assert.notEqual(serviceNotice(restored, detail, start + 90000).text, notice.text)
})

test('unrecognized actions and legacy notices use demo text', () => {
	const mitigation = {
		messageKey: 'demo.storage.unavailable',
		messageParams: { action: 'unknown' },
		bannerCopy: 'Server text'
	}
	const fallback = serviceNotice(initial, down)
	assert.equal(fallback.text, 'Some actions are paused while the service is unavailable.')
	assert.equal(serviceNotice(initial, { ...down, mitigation }).text, fallback.text)
	assert.equal(unavailable(down, orderRpc), true)
	assert.equal(unavailable({ ...down, mitigation: { rpcs: [] } }, resetRpc), false)
})
