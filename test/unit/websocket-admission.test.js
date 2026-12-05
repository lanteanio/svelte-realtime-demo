import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sessionRenewalInterval, websocketAdmission, websocketSourceLimit } from '../../scripts/websocket-admission.mjs'
import { createUpgradeAdmission } from '../../node_modules/svelte-adapter-uws/src/runtime/utils/upgrade-admission.js'
import { createSourceCapacity } from '../../src/lib/server/ws-source-capacity.js'
import { sourceAddressBucket } from '../../src/lib/server/rpc-budget-key.js'

test('deployment and arbitrary build paths retain finite admission limits', () => {
	for (const env of [{}, { SRD_LOCAL_LOAD_TEST: '1' }, { SRD_LOCAL_LOAD_TEST: '1', BUILD_OUT_DIR: 'build' }]) {
		const config = websocketAdmission(env)
		assert.equal(config.upgradeRateLimit, 100)
		assert.equal(config.authPathRateLimit, 300)
		assert.equal(config.upgradeAdmission.maxConnections, 2000)
		assert.equal(websocketSourceLimit(env), 80)
	}
})

test('local load tests have a separate finite socket budget', () => {
	const env = { SRD_LOCAL_LOAD_TEST: '1', BUILD_OUT_DIR: 'build-runs/srd-build-123-456' }
	const config = websocketAdmission(env)
	assert.equal(config.upgradeRateLimit, 0)
	assert.equal(config.upgradeAdmission.maxConnections, 12000)
	assert.equal(websocketSourceLimit(env), 12000)
	assert.equal(sessionRenewalInterval(env), 20 * 60 * 1000)
	const shortcut = { ...env, SRD_LOCAL_E2E_SESSION_RENEWAL: '1' }
	assert.equal(sessionRenewalInterval(shortcut), 5_000)
	assert.equal(sessionRenewalInterval({ ...shortcut, BUILD_OUT_DIR: 'build' }), 20 * 60 * 1000)
})

test('sequential completed handshakes still hold the deployment connection ceiling', () => {
	const admission = createUpgradeAdmission(websocketAdmission({}).upgradeAdmission)
	for (let i = 0; i < 2000; i++) {
		assert.equal(admission.tryAcquireConnection(), true)
		assert.equal(admission.tryAcquire(), true)
		admission.release()
	}
	assert.equal(admission.tryAcquireConnection(), false)
	assert.equal(admission.connectionHeadroom, 0)
	admission.releaseConnection()
	assert.equal(admission.tryAcquireConnection(), true)
	assert.equal(admission.tryAcquireConnection(), false)
})

test('only an opened socket holds its source permit, and only its close releases it', () => {
	const permits = createSourceCapacity(1)
	const source = sourceAddressBucket('192.0.2.1', {})
	const alias = sourceAddressBucket('::ffff:c000:201', {})
	const other = sourceAddressBucket('192.0.2.2', {})
	const first = {}, refused = {}, peer = {}

	// An abandoned preflight and two admitted preflights all leave the slot free.
	assert.equal(permits.available(source), true)
	assert.equal(permits.available(source), true)
	assert.equal(permits.available(alias), true)
	assert.equal(permits.open(first, source), true)
	assert.equal(permits.available(alias), false)
	assert.equal(permits.open(refused, alias), false)
	assert.equal(permits.close(refused), false)
	assert.equal(permits.available(source), false)
	assert.equal(permits.open(peer, other), true)

	assert.equal(permits.close(first), true)
	assert.equal(permits.open(refused, alias), true)
	assert.equal(permits.close(first), false)
	assert.equal(permits.available(source), false)
	assert.equal(permits.close(peer), true)
	assert.equal(permits.close(refused), true)
	assert.equal(permits.available(source), true)
})
