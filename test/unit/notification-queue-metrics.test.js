import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNotificationQueueMetrics } from '../../src/lib/server/notification-queue-metrics.js'

test('overlapping scrapes share one Redis read and export the three unlabeled values', async () => {
	let reads = 0
	const collect = createNotificationQueueMetrics(async () => {
		reads++
		return { pending: 3, bytes: 713, oldestOverdueSeconds: 2.25 }
	})
	const [first, second] = await Promise.all([collect(), collect()])
	assert.equal(first, second)
	assert.match(first, /^demo_notification_queue_entries 3$/m)
	assert.match(first, /^demo_notification_queue_bytes 713$/m)
	assert.match(first, /^demo_notification_queue_oldest_overdue_seconds 2\.25$/m)
	assert.equal(await collect(), first)
	assert.equal(reads, 1)
})

test('when Redis fails or stalls the scrape omits the queue sample', async () => {
	const failed = createNotificationQueueMetrics(async () => { throw new Error('unavailable') })
	assert.equal(await failed(), '')
	let reads = 0
	const stalled = createNotificationQueueMetrics(() => {
		reads++
		return new Promise(() => {})
	})
	assert.equal(await stalled(), '')
	assert.equal(await stalled(), '')
	assert.equal(reads, 1)
})
