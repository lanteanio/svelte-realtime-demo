import assert from 'node:assert/strict'
import { test } from 'node:test'
import { requireSubscribeHooks, topicDenial } from '../../src/lib/server/subscribe-hooks.js'

test('a realtime() result without both subscribe hooks stops startup and names the fix', () => {
	const fn = () => {}
	for (const config of [undefined, null, {}, { subscribe: fn }, { subscribeBatch: fn }, { subscribe: fn, subscribeBatch: 'x' }]) {
		assert.throws(() => requireSubscribeHooks(config), (/** @type {Error} */ error) => {
			assert.match(error.message, /no subscribe hooks/)
			assert.match(error.message, /npm ci/)
			assert.match(error.message, /0\.6\.0-next\.92/)
			return true
		})
	}
})

test('both hooks present are returned unchanged', () => {
	const subscribe = () => {}
	const subscribeBatch = () => {}
	const config = { subscribe, subscribeBatch, open: () => {} }
	assert.deepEqual(requireSubscribeHooks(config), { subscribe, subscribeBatch })
	assert.equal(requireSubscribeHooks({ subscribe, subscribeBatch }).subscribe, subscribe)
})

test('the members-only room is refused to everyone, on its data and presence topics only', () => {
	for (const user of [null, undefined, {}, { org: 'acme' }, { org: 'globex', tenant: 'acme' }]) {
		assert.equal(topicDenial('demos:chat:private', user), 'FORBIDDEN')
		assert.equal(topicDenial('demos:chat:private:presence', user), 'FORBIDDEN')
	}
	for (const topic of ['demos:chat:general', 'demos:chat:random', 'demos:chat:privately', 'demos:chat:private:x']) {
		assert.equal(topicDenial(topic, { org: 'acme' }), null, topic)
	}
})

test('an org audit log is readable by that org only', () => {
	assert.equal(topicDenial('audit:acme', { org: 'acme' }), null)
	assert.equal(topicDenial('audit:globex', { org: 'globex' }), null)
	for (const user of [{ org: 'globex' }, { org: 'acme ' }, { org: null }, {}, null, undefined]) {
		assert.equal(topicDenial('audit:acme', user), 'FORBIDDEN', JSON.stringify(user))
	}
	assert.equal(topicDenial('audit:globex', { org: 'acme', tenant: 'globex' }), 'FORBIDDEN', 'the tenant is not the org')
})

test('an audit slug that names no demo org is refused to everyone', () => {
	for (const user of [{ org: null }, { org: 'acme' }, { org: 'globex' }, { org: 'initech' }, null]) {
		for (const topic of ['audit:initech', 'audit:', 'audit:acme:x', 'audit:ACME', 'audit:acme ']) {
			assert.equal(topicDenial(topic, user), 'FORBIDDEN', `${topic} for ${JSON.stringify(user)}`)
		}
	}
})

test('a topic left in wire form or not a string is refused', () => {
	for (const topic of ['@t/globex/audit:globex', '@t/acme/audit:acme', '@t/acme/demos:chat:general', undefined, null, 42, ['audit:acme']]) {
		assert.equal(topicDenial(topic, { org: 'acme' }), 'FORBIDDEN', String(topic))
	}
})
