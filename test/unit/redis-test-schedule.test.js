import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { partitionRedisTestFiles, runRedisTestPhases } from '../../scripts/redis-test-schedule.mjs'

test('monitor tests start after ordinary exit and never overlap another test process', async () => {
	const events = []
	let active = 0
	const status = await runRedisTestPhases([
		'first.test.js', 'first.monitor.test.js', 'second.monitor.test.js', 'second.test.js'
	], async files => {
		active++
		assert.equal(active, 1, 'a second process must not start while another is active')
		events.push(['start', files])
		await delay(files[0].startsWith('first.monitor') ? 5 : 1)
		events.push(['exit', files])
		active--
		return 0
	})
	assert.equal(status, 0)
	assert.deepEqual(events, [
		['start', ['first.test.js', 'second.test.js']],
		['exit', ['first.test.js', 'second.test.js']],
		['start', ['first.monitor.test.js']],
		['exit', ['first.monitor.test.js']],
		['start', ['second.monitor.test.js']],
		['exit', ['second.monitor.test.js']]
	])
})

test('a failed ordinary process prevents every monitor start', async () => {
	const calls = []
	const status = await runRedisTestPhases(['ordinary.test.js', 'quiet.monitor.test.js'], async files => {
		calls.push(files)
		return 9
	})
	assert.equal(status, 9)
	assert.deepEqual(calls, [['ordinary.test.js']])
})

test('a failed monitor process exits before cleanup and stops later monitor files', async () => {
	const calls = []
	const status = await runRedisTestPhases(['first.monitor.test.js', 'second.monitor.test.js'], async files => {
		calls.push(files)
		return calls.length === 1 ? 4 : 0
	})
	assert.equal(status, 4)
	assert.deepEqual(calls, [['first.monitor.test.js']])
})

test('only the exact monitor suffix selects the quiet phase', () => {
	assert.deepEqual(partitionRedisTestFiles(['maintenance-monitor.test.js', 'notes.monitor.test.js']), {
		ordinary: ['maintenance-monitor.test.js'], monitor: ['notes.monitor.test.js']
	})
})
