import { expect } from '@playwright/test'
import { envelopes } from './visitor-sockets.js'

export function watchRecipientIds(seller) {
	const ids = new Set()
	seller.on('websocket', socket => {
		socket.on('framereceived', ({ payload }) => {
			for (const frame of envelopes([payload])) {
				const updates = frame?.topic === '__rpc'
					? (frame.event === '__batch' ? frame.data.batch : [frame.data])
					: [frame]
				for (const update of updates) {
					if (update?.topic?.split('/').at(-1) !== 'gallery:recipients' || !Array.isArray(update.data)) continue
					ids.clear()
					for (const profile of update.data) ids.add(profile.id)
				}
			}
		})
	})
	return ids
}

export async function waitForBidder(seller, recipients, ...bidders) {
	const ids = await Promise.all(bidders.map(bidder => bidder.getByTestId('my-id').getAttribute('data-user-id')))
	for (const id of ids) expect(id).toBeTruthy()
	// A recently disconnected visitor can keep the button count positive
	// before the new bidder appears in this seller's recipient snapshot.
	await expect.poll(() => ids.filter(id => !recipients.has(id)), { timeout: 10_000 }).toEqual([])
	await expect.poll(async () => {
		const text = await seller.getByTestId('list-submit').textContent()
		return Number(text?.match(/(\d+)\s+bidder/)?.[1] ?? 0)
	}, { timeout: 10_000 }).toBeGreaterThanOrEqual(ids.length)
}
