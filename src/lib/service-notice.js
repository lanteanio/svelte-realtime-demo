export const orderRpc = 'demos/checkout/placeOrder'
export const resetRpc = 'demos/checkout/reset'

/** @typedef {typeof import('svelte-realtime/client').degradation.current} Detail */

/** @param {Detail} detail @param {string} rpc */
export function unavailable(detail, rpc) {
	// Older workers can signal a storage outage without a list of RPCs.
	const affected = detail.mitigation?.rpcs
	return detail.active && (!affected || affected.includes(rpc))
}

/** @param {Detail} detail */
function message(detail) {
	const notice = detail.active ? detail.mitigation : detail.recovery
	if (notice?.messageParams?.action === 'checkout') {
		if (detail.active && notice.messageKey === 'demo.storage.unavailable') {
			return 'Checkout is paused because shared storage is unavailable.'
		}
		if (!detail.active && notice.messageKey === 'demo.storage.restored') {
			return 'Shared storage is back. You can use checkout again.'
		}
	}
	return detail.active ? 'Some actions are paused while the service is unavailable.' : 'Service restored.'
}

// One text change per transition. Repeated pushes must never move the
// retry time. Only recovery can make an affected action available again.
/** @param {{active: boolean, text: string}} previous @param {Detail} detail */
export function serviceNotice(previous, detail, now = Date.now()) {
	if (previous.active === detail.active) return previous
	let text = message(detail)
	const delay = detail.mitigation?.retryAfterMs
	if (detail.active && delay && delay > 0) {
		const deadline = new Date(now + delay)
		if (Number.isFinite(deadline.getTime())) {
			text += ` Check again after ${deadline.toLocaleTimeString()}.`
		}
	}
	return { active: detail.active, text }
}
