/** Leave text editing, redo, held keys and already-handled gestures alone. */
export function isBoardUndoShortcut(event) {
	if (event.defaultPrevented || event.repeat || event.shiftKey || event.altKey) return false
	if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return false
	const target = event.target
	return !target?.isContentEditable && !target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')
}

/** Update once immediately, then while a deadline is live through its expiry. */
export function startUndoCountdown(deadlines, update) {
	let timer
	function tick() {
		const now = Date.now()
		update(now)
		const shown = deadlines.find(deadline => deadline > now)
		if (shown === undefined) return
		const nextSecond = (shown - now) % 1000 || 1000
		// Hidden receipts can expire between two ticks of the visible one.
		let delay = nextSecond
		for (const deadline of deadlines) {
			if (deadline > now) delay = Math.min(delay, deadline - now)
		}
		// PostgreSQL receipt times can include a fraction of a millisecond.
		timer = setTimeout(tick, Math.ceil(delay))
	}
	tick()
	return () => clearTimeout(timer)
}
