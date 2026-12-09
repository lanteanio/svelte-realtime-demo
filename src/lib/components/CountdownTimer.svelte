<!--
	CountdownTimer - shows time remaining before a board expires.

	Uses DaisyUI's countdown component for the animated digit transition.
	Updates every second. Changes color as the deadline approaches:
	- > 10 min: neutral (text-base-content/50)
	- 5-10 min: warning
	- < 5 min: error (pulses)
-->
<script module>
	import { readable } from 'svelte/store'

	const clock = readable(0, set => {
		if (typeof window === 'undefined') return
		set(Date.now())
		const timer = setInterval(() => set(Date.now()), 1000)
		return () => clearInterval(timer)
	})
</script>
<script>
	const TTL_MS = 60 * 60 * 1000

	let { lastActivity } = $props()

	const expiresAt = $derived(new Date(lastActivity).getTime() + TTL_MS)
	const remaining = $derived($clock ? Math.max(0, expiresAt - $clock) : 0)

	const minutes = $derived(Math.floor(remaining / 60000))
	const seconds = $derived(Math.floor((remaining % 60000) / 1000))

	// The resting tint is a theme token at an opacity that clears the
	// contrast floor in BOTH themes; at /50 the digits disappeared into
	// the card background in dark.
	const urgency = $derived(
		remaining === 0 ? 'text-error' :
		minutes < 5 ? 'text-error animate-pulse' :
		minutes < 10 ? 'text-warning' :
		'text-base-content/70'
	)
</script>

<span class="countdown font-mono text-xs shrink-0 whitespace-nowrap {urgency}">
	<span style="--value:{minutes};" aria-label={String(minutes)}>{minutes}</span>
	:
	<span style="--value:{seconds}; --digits: 2;" aria-label={String(seconds)}>{seconds}</span>
</span>
