import { DEMO_TENANTS } from './tenants.js'
import { sourceDigestOf } from './rpc-budget-key.js'

/** Refresh rooms that still have real socket subscriptions on this worker. */
export async function renewOccupiedChatRooms(store, platform) {
	const occupied = []
	const sources = new Map(await store.trackedSources())
	for (const [room, source] of sources) {
		const topic = 'demos:chat:' + room
		const scopes = [topic, ...DEMO_TENANTS.map(tenant => '@t/' + tenant + '/' + topic)]
		const matchingSubscriber = topic => {
			if (!platform.subscribers(topic)) return false
			if (!source) return true
			let sameNetwork = false
			platform.forEachSubscriber(topic, (_ws, userData) => {
				sameNetwork ||= sourceDigestOf(userData) === source
			})
			return sameNetwork
		}
		if (scopes.some(t => matchingSubscriber(t) || matchingSubscriber(t + ':presence'))) occupied.push(room)
	}
	if (occupied.length) await store.renew(occupied, sources)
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
