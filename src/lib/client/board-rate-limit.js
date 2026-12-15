// A countdown only replaces the notes error while a rate limit is active.
// The server sends milliseconds. Older replies give the delay in the message.
export function startNoteCountdown(error, update) {
	const delay = Number.isFinite(error?.retryAfter)
		? error.retryAfter
		: Number(error?.message?.match(/\bRetry in (\d+)s\b/)?.[1]) * 1000
	if (error?.code !== 'RATE_LIMITED' || !Number.isFinite(delay) || delay <= 0) {
		update(null)
		return
	}

	const deadline = Date.now() + delay
	let timer
	function tick() {
		const remaining = Math.max(0, deadline - Date.now())
		update(Math.ceil(remaining / 1000))
		if (remaining > 0) timer = setTimeout(tick, remaining % 1000 || 1000)
	}
	tick()
	return () => clearTimeout(timer)
}
