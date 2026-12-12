import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus'
import { boardCapacitySamples } from '$lib/server/db'
import { metrics } from '$lib/server/metrics'
import { createCachedScrape } from './cached-scrape.js'

const full = metrics.counter('demo_board_capacity_rejections_total', 'Board storage writes refused on this replica.', ['scope'])
const messages = new Map([
	['fleet', 'Board storage is full. Try again after old boards and notes expire.'],
	['board', 'This board has reached its storage limit. Remove notes or shorten their text.'],
	['visitor', 'You have reached your board storage limit. Remove notes or wait for old boards to expire.'],
	['example', 'Your network address has reached its shared storage limit on the example board. Try another board or wait for old notes to expire.'],
	['source', 'Your network address has reached its shared board storage limit. Wait for old boards or notes to be removed.']
])

export async function boardWrite(write, reject) {
	try {
		return await write()
	} catch (error) {
		const message = messages.get(error?.detail)
		if (error?.code === 'P0B01' && message) {
			full.inc({ scope: error.detail })
			reject('FULL', message)
		}
		if (error?.code === 'UNAUTHENTICATED' || error?.code === 'UNAVAILABLE') reject(error.code, error.message)
		throw error
	}
}

const shared = createMetrics()
const labels = ['scope', 'resource']
const retained = shared.gauge('demo_board_capacity_used', 'Fleet usage or maximum single board, visitor or network usage.', labels)
const limit = shared.gauge('demo_board_capacity_limit', 'Capacity limit for boards, notes or retained bytes.', labels)

export const boardMetrics = createCachedScrape(async () => {
	for (const sample of await boardCapacitySamples()) {
		for (const resource of ['boards', 'notes', 'bytes']) {
			if (!sample.limits[resource]) continue
			const dimensions = { scope: sample.kind, resource }
			retained.set(dimensions, sample[resource])
			limit.set(dimensions, sample.limits[resource])
		}
	}
	return shared.serialize()
})
