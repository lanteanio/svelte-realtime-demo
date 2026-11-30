import { DEMO_TENANTS } from './tenants.js'

/** Refresh rooms that still have real socket subscriptions on this worker. */
export async function renewOccupiedChatRooms(store, platform) {
	const occupied = []
	for (const room of await store.tracked()) {
		const topic = 'demos:chat:' + room
		const scopes = [topic, ...DEMO_TENANTS.map(tenant => '@t/' + tenant + '/' + topic)]
		if (scopes.some(t => platform.subscribers(t) > 0 || platform.subscribers(t + ':presence') > 0)) occupied.push(room)
	}
	if (occupied.length) await store.renew(occupied)
}

export function startChatRoomRenewal(store, platform) {
	let busy = false
	const tick = async () => {
		if (busy) return
		busy = true
		try { await renewOccupiedChatRooms(store, platform) }
		catch { console.warn('[chat] room membership refresh unavailable') }
		finally { busy = false }
	}
	const timer = setInterval(tick, 60_000)
	timer.unref()
	void tick()
	return () => clearInterval(timer)
}
