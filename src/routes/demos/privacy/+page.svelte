<!--
	/demos/privacy - k-anonymity + differential privacy on aggregates.

	Pick a mood; the RAW card moves immediately with exact values while
	the PROTECTED card holds until 3 distinct people have submitted in
	the current one-minute round - and then publishes with calibrated
	Laplace noise. Below k the protected card simply does not move:
	suppression means the k-drop itself is invisible.
-->
<script>
	import { useVisitorIdentity } from '$lib/visitor-identity'
	import { onMount } from 'svelte'
	import { status } from 'svelte-adapter-uws/client'
	import { submitMood, roundInfo, rawMood, privateMood, inviteCompanions } from '$live/demos/privacy'

	const visitor = useVisitorIdentity()
	const me = $derived(visitor.current)

	let raw = $state(/** @type {{ sum: number, n: number, avg: number } | undefined} */ (undefined))
	let protectedState = $state(/** @type {{ sum: number, n: number, avg: number, released: boolean } | undefined} */ (undefined))

	let round = $state(/** @type {{ roundId: number, distinct: number, k: number, resetInSeconds: number } | null} */ (null))
	let lastError = $state('')
	let submitting = $state(false)
	let submittedScore = $state(/** @type {number | null} */ (null))
	let connected = false
	let connection = 0

	async function refreshRound() {
		if (!connected) return
		const requestConnection = connection
		try {
			const info = await roundInfo()
			if (requestConnection !== connection) return
			round = info
			tickedReset = round.resetInSeconds
		} catch (err) {
			if (requestConnection === connection) lastError = err?.message ?? String(err)
		}
	}

	// The countdown is polled every 5s but ticks every second: a frozen
	// number that jumps five at a time sits directly beside a privacy
	// guarantee and reads as breakage. `round.resetInSeconds` is the
	// authoritative reading; this only interpolates between polls and is
	// overwritten by every refresh.
	let tickedReset = $state(/** @type {number | null} */ (null))

	onMount(() => {
		let protectedStreamReady = false
		let latestProtected = undefined
		const offProtectedStatus = privateMood.round.status.subscribe(next => {
			protectedStreamReady = next === 'connected'
			if (connected && protectedStreamReady && latestProtected !== undefined) {
				protectedState = latestProtected
			}
		})
		const offStatus = status.subscribe(next => {
			// A hidden tab can suspend a still-live socket.
			const open = next === 'open' || next === 'suspended'
			if (connected === open) return
			connected = open
			connection++
			if (connected) {
				if (protectedStreamReady && latestProtected !== undefined) protectedState = latestProtected
				void refreshRound()
			} else {
				round = null
				protectedState = undefined
				tickedReset = null
			}
		})
		const offRaw = rawMood.round.subscribe(v => { raw = v ?? undefined })
		// Subscribing may synchronously replay a cached value from an earlier
		// visit. Wait until the stream confirms connected on this socket.
		const offProtected = privateMood.round.subscribe(v => {
			latestProtected = v ?? undefined
			if (connected && protectedStreamReady) protectedState = latestProtected
		})
		const poll = setInterval(refreshRound, 5000)
		const tick = setInterval(() => {
			if (tickedReset !== null && tickedReset > 0) tickedReset -= 1
		}, 1000)
		return () => {
			connected = false
			connection++
			offStatus()
			offProtectedStatus()
			offRaw()
			offProtected()
			clearInterval(poll)
			clearInterval(tick)
		}
	})

	let inviting = $state(false)
	async function handleInvite() {
		if (inviting) return
		inviting = true
		lastError = ''
		try {
			await inviteCompanions()
			await refreshRound()
		} catch (err) {
			lastError = err?.code ? `${err.code}: ${err.message ?? ''}` : (err?.message ?? String(err))
		} finally {
			inviting = false
		}
	}

	async function handleSubmit(score) {
		if (submitting) return
		submitting = true
		lastError = ''
		try {
			await submitMood(score)
			submittedScore = score
			await refreshRound()
		} catch (err) {
			lastError = err?.code ? `${err.code}: ${err.message ?? ''}` : (err?.message ?? String(err))
		} finally {
			submitting = false
		}
	}

	const MOODS = [
		{ score: 1, emoji: '😫', label: 'rough' },
		{ score: 2, emoji: '🙁', label: 'meh' },
		{ score: 3, emoji: '😐', label: 'okay' },
		{ score: 4, emoji: '🙂', label: 'good' },
		{ score: 5, emoji: '😄', label: 'great' }
	]

	function fmt(x, digits = 2) {
		return typeof x === 'number' && Number.isFinite(x) ? x.toFixed(digits) : '-'
	}
</script>

<div class="max-w-3xl mx-auto p-8 space-y-4">
	<header>
		<h1 class="page-title mt-2">Aggregate privacy: k-anonymity + differential privacy</h1>
	</header>

	<!-- Mood picker. It follows the title directly, ahead of all prose, so
	     the only text above the page's one action is the title and this
	     card's heading. That holds the first button on the first screen of
	     a 390px-tall landscape phone, where a wide system font runs the
	     title to two lines and leaves no room for a paragraph between the
	     two. The identity line sits under the buttons for the same reason. -->
	<section class="card bg-base-200" data-testid="pv-picker-section">
		<div class="card-body py-3 space-y-2">
			<h2 class="section-title card-title">How is your day?</h2>
			<div class="flex flex-wrap gap-2">
				{#each MOODS as m (m.score)}
					<!-- The page's single participatory act: keep the compact dress on
					     fine pointers, meet the 44px platform floor where taps land. -->
					<!-- The scale labels used to live only in `title`, so touch
					     visitors never saw them and screen readers announced an
					     emoji plus a bare digit - leaving the 1-5 direction a
					     guess for exactly the people who most need it stated. -->
					<button
						class="btn btn-sm h-auto flex-col gap-0.5 py-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						class:btn-primary={submittedScore === m.score}
						onclick={() => handleSubmit(m.score)}
						disabled={submitting}
						data-testid="pv-submit-{m.score}"
						aria-label="{m.label} - {m.score} of 5"
					>
						<span class="text-lg leading-none">{m.emoji}</span>
						<span class="text-[0.65rem] leading-none" data-testid="pv-mood-label-{m.score}">{m.label}</span>
					</button>
				{/each}
			</div>
			<p class="text-xs text-muted">Each submission feeds both aggregates.</p>
			{#if visitor.confirmed && me}
				<p class="text-xs text-muted">
					Submitting as
					<span class="inline-block w-2 h-2 rounded-full align-middle" style:background={me.color}></span>
					<strong>{me.name}</strong>
					{#if me.id}<span class="font-mono">({me.id.slice(0, 8)})</span>{/if}
				</p>
			{/if}
			<!-- Crossing k needs three DISTINCT contributors, and "open two
			     more browsers" is not something a phone visitor can do at
			     all - which was most of the audience for the page's headline
			     behaviour. These companions publish ordinary events under
			     their own ids, so k is crossed by the real mechanism; nothing
			     about the gate or the noise is bypassed. -->
			<div class="flex flex-wrap items-center gap-2 pt-1">
				<button
					class="btn btn-sm btn-outline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
					onclick={handleInvite}
					disabled={inviting}
					data-testid="pv-invite"
				>
					{inviting ? 'Adding...' : 'Add 2 simulated contributors'}
				</button>
				<span class="text-xs text-muted" data-testid="pv-invite-note">
					Alone? These are two clearly-marked stand-ins that submit like anyone
					else, so this round can reach k = 3 and the protected card can publish.
				</span>
			</div>
			{#if submittedScore !== null}
				<p class="text-xs text-muted" data-testid="pv-submit-note">
					Submitted {submittedScore}/5. Each submission adds an event. The cohort counts each contributor once.
				</p>
			{/if}
			{#if lastError}
				<p class="text-xs text-error" data-testid="pv-error">{lastError}</p>
			{/if}
		</div>
	</section>

	<!-- What the two cards below will do, read after the action rather than
	     before it. The mechanism stays one tap away for whoever wants it. -->
	<div>
		<p class="text-sm text-muted" data-testid="pv-lede">
			Pick a mood above. The raw card moves at once; the protected one
			stays put until three distinct people have submitted this round,
			then publishes with noise added.
		</p>
		<details class="text-sm text-muted mt-1">
			<summary class="cursor-pointer" data-testid="pv-mechanism-toggle">How the two aggregates differ</summary>
			<p class="mt-1">
			One "team mood" source topic, two <code>live.aggregate</code> exports with
			identical reducers. The raw one publishes exact values on every submission.
			The protected one declares <code>privacy: &#123; k: 3, epsilon: 1.0, noise:
			'laplace', strategy: 'hybrid' &#125;</code>: below 3 distinct contributors in
			the current one-minute round it simply <strong>does not move</strong> - the
			last published value is held, never replaced with a null or a marker, because
			the drop below k is itself the signal k-anonymity hides. At k it publishes
			with calibrated Laplace noise.
			</p>
		</details>
	</div>

	<!-- Raw vs protected -->
	<div class="grid grid-cols-1 @2xl:grid-cols-2 gap-4">
		<section class="card bg-base-100 border border-base-300" data-testid="pv-raw-card">
			<div class="card-body py-3 space-y-1">
				<div class="flex justify-between items-baseline">
					<h2 class="section-title card-title">Raw (this round)</h2>
					<span class="text-xs text-muted">exact, every event</span>
				</div>
				{#if raw && raw.n > 0}
					<p class="text-4xl font-bold tabular-nums" data-testid="pv-raw-avg">{fmt(raw.avg)}</p>
					<p class="text-xs text-muted">
						average of <span class="font-mono" data-testid="pv-raw-n">{raw.n}</span>
						submission{raw.n === 1 ? '' : 's'}
					</p>
				{:else}
					<p class="text-muted text-sm" data-testid="pv-raw-empty">No submissions this round yet.</p>
				{/if}
			</div>
		</section>

		<section class="card bg-base-100 border border-base-300" data-testid="pv-protected-card">
			<div class="card-body py-3 space-y-1">
				<div class="flex justify-between items-baseline">
					<h2 class="section-title card-title">Protected (this round)</h2>
					<span class="text-xs text-muted">k = 3, Laplace noise</span>
				</div>
				<div data-testid="pv-protected-value-area">
					{#if protectedState?.released === true}
						<p class="text-4xl font-bold tabular-nums" data-testid="pv-protected-value">{fmt(protectedState.avg)}</p>
						<!-- "noisy average of a noisy N submissions" parsed as a
						     typo and buried the actual point: the COUNT is noised
						     too, which is why it can be fractional. -->
						<p class="text-xs text-muted">
							Noise is added to the average and to the submission count alike -
							which is why the count reads
							<span class="font-mono" data-testid="pv-protected-n">{fmt(protectedState.n, 1)}</span>
							rather than a whole number. This is the latest published value.
						</p>
					{:else}
						<p class="text-muted text-sm" data-testid="pv-protected-held">
							Held. Nothing has been published yet: no round has reached
							3 distinct contributors.
						</p>
					{/if}
				</div>
				{#if round}
					<!-- The round id rides as an attribute rather than as text: it
					     names which round the counts beside it belong to, which
					     matters to anything comparing two readings, but it is a
					     window index and not something to put in front of a
					     visitor reading a sentence about contributors. -->
					<p class="text-xs text-muted border-t border-base-300 pt-2 mt-1" data-testid="pv-round-hint" data-round-id={round.roundId}>
						<span data-testid="pv-round-distinct">{round.distinct}</span> of
						<span data-testid="pv-round-k">{round.k}</span> distinct contributors this
						round (resets in ~<span data-testid="pv-round-reset">{tickedReset ?? round.resetInSeconds}</span>s).
						<!-- The old wording credited the raw aggregate, which only
						     exposes an event count - never the distinct-contributor
						     count shown here. On a page about honesty, the source of
						     the number has to be named accurately. -->
						You can see this only because a demo-only
						<code>roundInfo()</code> endpoint reports it; neither aggregate
						exposes cohort size, and the protected output never reveals it.
					</p>
				{/if}
			</div>
		</section>
	</div>

	<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2" data-testid="pv-explainer">
		<p>
			Server: two exports over one source - <code>rawMood = live.aggregate(source,
			reducers, &#123; topic &#125;)</code> and <code>privateMood =
			live.aggregate(source, reducers, &#123; topic, privacy: &#123; k: 3, epsilon: 1.0,
			noise: 'laplace', strategy: 'hybrid', contributor: (d) =&gt; d.userId &#125;
			&#125;)</code>. Privacy is declaration-time; the reducers are untouched.
		</p>
		<p>
			Both aggregates run a per-minute tumbling window, so the k-anonymity cohort
			re-earns its k every round (a lifetime cohort would pass the gate forever after the third
			visitor ever). The noise offset is seeded per (topic, window): every cluster
			replica emits identical values, and a fresh window draws fresh noise. A fresh
			subscriber below k sees the held value, never the live below-k aggregate.
			See <a class="link" href="https://github.com/lanteanio/svelte-realtime-demo/blob/main/src/live/demos/privacy.js" target="_blank" rel="noopener noreferrer">privacy.js</a>.
		</p>
	</aside>
</div>
