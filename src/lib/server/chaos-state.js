/** @type {Map<string, { runId: string, tenantId: string | null, seed: number, dropRate: number, tickN: number, deliveredN: number, rng: () => number }>} */
export const states = new Map()

// Remove the run even when the user disconnects without clicking Stop.
export function onClose(ws) {
	const userId = ws?.getUserData?.()?.id
	if (userId) states.delete(userId)
}
