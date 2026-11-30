import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus'

/**
 * Any replica can answer a scrape. Read the shared queue at most once per
 * second, and leave the other metrics available when Redis is slow or down.
 * @param {() => Promise<{pending: number, bytes: number, oldestOverdueSeconds: number}>} readStats
 */
export function createNotificationQueueMetrics(readStats) {
	const registry = createMetrics()
	const depth = registry.gauge('demo_notification_queue_entries', 'Pending slots in the shared notification queue.')
	const bytes = registry.gauge('demo_notification_queue_bytes', 'Serialized payload bytes in indexed notification entries.')
	const overdue = registry.gauge('demo_notification_queue_oldest_overdue_seconds', 'Seconds past the earliest pending notification deadline, or zero when none is late.')

	let reading = false
	let nextReadAt = 0
	let sample = Promise.resolve('')
	return function collect() {
		if (reading || Date.now() < nextReadAt) return sample
		reading = true
		sample = new Promise((resolve) => {
			const deadline = setTimeout(() => resolve(''), 250)
			Promise.resolve().then(readStats).then((stats) => {
				depth.set(stats.pending)
				bytes.set(stats.bytes)
				overdue.set(stats.oldestOverdueSeconds)
				resolve(registry.serialize())
			}).catch(() => resolve('')).finally(() => {
				clearTimeout(deadline)
				nextReadAt = Date.now() + 1000
				reading = false
			})
		})
		return sample
	}
}
