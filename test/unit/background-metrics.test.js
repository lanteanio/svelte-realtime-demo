import assert from 'node:assert/strict'
import test from 'node:test'
import { BACKGROUND_METRICS } from 'svelte-realtime/server'
import { metrics } from '../../src/lib/server/metrics.js'

test('job workers can share the realtime duration histogram with its declared buckets', () => {
	const { name, help, labelNames, buckets } = BACKGROUND_METRICS.duration
	const duration = metrics.histogram(name, help, { labelNames: [...labelNames], buckets: [...buckets] })
	duration.observe({ kind: 'task', result: 'ok' }, 15)
	const lines = metrics.serialize().split('\n').filter(line => line.startsWith(name + '_bucket{'))
	for (const upper of buckets) assert.ok(lines.some(line => line.includes(`le="${upper}"`)))
})
