<!--
	/demos/from-seq: two reconnect ladders, a replay buffer and delta.fromSeq.

	A 1Hz cron publishes numbered events. The page renders received events
	with a tier badge: `rehydrate` (loader), `live` (cron tick during your
	subscription), or `fromSeq` (gap-fill through the `delta.fromSeq(sinceSeq)`
	bridge).

	Click Pause to drop the subscription; the cron keeps publishing. Click
	Resume to subscribe again. The default stream declares a replay buffer:
	a short gap fills from it with rows marked `replay`, and a gap longer
	than the buffer reloads through the loader. The fromSeq stream declares
	no buffer. Its gap fills from the
	durable store through `delta.fromSeq`, tagged `fromSeq`. A stream
	resumes one way or the other, never both.
-->
<script>
	import { useVisitorIdentity } from '$lib/visitor-identity'
	import { isTemporaryRefusal, retryRefusedStream } from '$lib/refusal-retry'
	import { onMount, untrack } from 'svelte'
	import { status } from 'svelte-adapter-uws/client'
	import {
		fromSeqSettings,
		eventStream,
		eventStreamFast
	} from '$live/demos/from-seq'

	const visitor = useVisitorIdentity()
	const me = $derived(visitor.current)

	// Pausing relies on the settings subscription to keep the producer awake.
	// Read its value first to start the subscription, even while connecting.
	const settings = retryRefusedStream(fromSeqSettings)
	const settingsStatus = settings.status
	const settingsError = settings.error
	const state = $derived($settings && $settingsStatus === 'connected' ? $settings : null)

	let entries = $state(/** @type {Array<{ id: string, seq: number, ts: number, message: string, tier: string }>} */ ([]))
	let streamLoaded = $state(false)
	let subscribed = $state(true)
	let pausedAt = $state(/** @type {number | null} */ (null))
	let fastPath = $state(false)
	let fastPathReady = $state(false)
	// Live events seen since the fromSeq stream was selected. A local count, not a
	// timestamp comparison, so the gate cannot depend on client/server clock
	// agreement. Not $state: it is only ever read to set fastPathReady.
	let liveSinceArm = 0

	let pausedAtSeq = $state(0)
	let resumedAt = $state(0)
	const replayBurstCount = $derived(entries.filter(e => e.tier === 'replay' && e.seq > pausedAtSeq).length)

	// Merge incoming SDK values into the local display list by id rather
	// than replacing wholesale. Without this, a pause+resume cycle that
	// clears the SDK's cached value mid-flight clobbers the page's
	// history to [] on the first callback firing of the resubscribe,
	// even though the wire-level gap-fill (replay buffer / fromSeq)
	// delivers the missed entries a moment later. By merging we preserve
	// the older rows the user has already seen and stamp the new ones
	// with whatever tier the server tagged them.
	//
	// The callback body runs under untrack() because the SDK's store fires
	// synchronously on subscribe with its current value -- which during
	// the resume-grace window is the retained array from the previous
	// session. Without untrack, that synchronous fire happens inside the
	// effect's tracking phase, the read of `entries` taints the effect,
	// the subsequent write triggers a re-run, and Svelte aborts with
	// effect_update_depth_exceeded.
	$effect(() => {
		if (!subscribed) return
		const stream = fastPath ? eventStreamFast : eventStream
		// Captured per subscription, so a straggler delivered from the previous
		// stream between the toggle and this effect's teardown cannot merge a
		// foreign sequence domain into the freshly cleared list.
		const armed = fastPath
		/** @param {unknown} v */
		function receive(v) {
			untrack(() => {
				if (armed !== fastPath || !Array.isArray(v)) return
				streamLoaded = true
				if (v.length === 0) return
				const merged = new Map(entries.map((e) => [e.id, e]))
				for (const e of v) {
					merged.set(e.id, e)
					// Arm on a live event ARRIVING, counted locally. Comparing the
					// server-stamped `e.ts` against a browser Date.now() gates the
					// whole feature on the two clocks agreeing: a client running
					// even slightly fast never arms, and the Pause button stays
					// disabled forever with no way to diagnose it.
					if (armed && e.tier === 'live') liveSinceArm++
					if (armed && liveSinceArm > 0) fastPathReady = true
				}
				entries = [...merged.values()].sort((a, b) => b.seq - a.seq)
			})
		}
		const off = stream.subscribe(receive)
		return () => {
			off()
			// Teardown still sees the previous subscription state. Check for
			// a pause after the stream's release microtask, when the retained
			// cursor includes frames received before the next paint.
			queueMicrotask(() => {
				if (subscribed || armed !== fastPath) return
				receive(stream.current)
				pausedAtSeq = entries[0]?.seq ?? 0
			})
		}
	})

	const tierCounts = $derived.by(() => {
		const c = { live: 0, rehydrate: 0, fromSeq: 0, replay: 0 }
		for (const e of entries) {
			const tier = e.tier
			if (c[tier] !== undefined) c[tier]++
		}
		return c
	})
	function tierBadgeClass(t) {
		switch (t) {
			case 'live': return 'badge-success'
			case 'replay': return 'badge-secondary'
			case 'fromSeq': return 'badge-warning'
			case 'rehydrate': return 'badge-info'
			default: return 'badge-ghost'
		}
	}

	function togglePause() {
		if (subscribed) {
			pausedAtSeq = entries.length > 0 ? entries[0].seq : 0
			subscribed = false
			pausedAt = Date.now()
			resumedAt = 0
		} else {
			subscribed = true
			pausedAt = null
			resumedAt = Date.now()
		}
	}

	function toggleFastPath() {
		if (!subscribed) return
		fastPath = !fastPath
		// The two streams use independent sequence domains; reset the
		// rendered projection when switching so equal sequence numbers from
		// the two domains cannot look duplicated.
		entries = []
		streamLoaded = false
		pausedAtSeq = 0
		liveSinceArm = 0
		fastPathReady = false
		resumedAt = 0
	}

	let nowMs = $state(Date.now())
	onMount(() => {
		const clockTimer = setInterval(() => { nowMs = Date.now() }, 250)
		return () => clearInterval(clockTimer)
	})

	function pausedFor() {
		if (pausedAt === null) return 0
		return Math.max(0, Math.floor((nowMs - pausedAt) / 1000))
	}

	// Banner stays up for 5s after resume so a user who looked away
	// catches the gap-fill confirmation.
	const showReplayBanner = $derived(
		subscribed &&
		resumedAt > 0 &&
		replayBurstCount > 0 &&
		(nowMs - resumedAt) < 5000
	)

	// The last retained event still fits. Elapsed time can only estimate
	// the gap because a paused page receives no ticks.
	const fromSeqHint = $derived.by(() => {
		if (subscribed || !state) return null
		const source = fastPath ? 'durable store' : 'replay buffer'
		const limit = `The ${source} covers up to ${state.storeRetain} missed events.`
		const firstMiss = state.storeRetain + 1
		const remaining = firstMiss - pausedFor()
		if (remaining > 0) {
			return `${limit} Pause about ${remaining}s more (${firstMiss}s total at 1Hz) to go past that limit.`
		}
		return `${limit} For a longer gap, Resume reloads the latest ${state.recentWindow} events through the loader.`
	})

	function timeOf(ts) {
		return new Date(ts).toLocaleTimeString()
	}

	// The rows carry their seq in a dedicated column; the message repeats it
	// on the wire, so strip the suffix for display only.
	function messageKind(m) {
		return String(m ?? '').replace(/\s#\d+$/, '')
	}

	// "subscribed" is only claimed when the connection is up and data has
	// actually arrived; a client-side toggle alone proves nothing offline.
	const displayStatus = $derived(
		!subscribed ? 'paused'
		: $status === 'open' || $status === 'suspended'
			? (streamLoaded ? 'subscribed' : 'subscribing...')
			: 'reconnecting'
	)
</script>

<div class="max-w-4xl mx-auto p-8 space-y-4">
	<header>

		<h1 class="page-title mt-2">Reconnect: replay buffer or delta.fromSeq gap fill</h1>
		<p class="text-sm text-muted mt-1">
			A 1Hz <code>live.cron</code> publishes numbered events and each row's
			badge names the path that delivered it. Pause, wait, then resume:
			the default stream fills short gaps from its replay buffer, and the
			fromSeq stream fills them from the durable store through
			<code>delta.fromSeq</code>. Gaps older than either reload through
			the loader.
		</p>
		{#if visitor.confirmed && me}
			<p class="text-xs text-muted mt-1">
				Watching as
				<span class="inline-block w-2 h-2 rounded-full align-middle" style:background={me.color}></span>
				<strong>{me.name}</strong>
				<span class="font-mono">({me.id.slice(0, 8)})</span>
			</p>
		{/if}
	</header>

	<!-- Controls + summary -->
	<section class="card bg-base-200" data-testid="controls-section">
		<div class="card-body py-3 space-y-2">
			<div class="flex flex-wrap items-center gap-2">
				<!-- Neutral action hues: success/info/warning stay reserved for tier semantics. -->
				<button
					class="btn btn-sm pointer-coarse:min-h-11 pointer-coarse:min-w-11 {subscribed ? 'btn-outline btn-primary' : 'btn-primary'}"
					onclick={togglePause}
					disabled={subscribed && (!state || (fastPath && !fastPathReady))}
					aria-describedby={!state ? 'fromseq-settings-status' : undefined}
					data-testid="toggle-subscribe"
				>
					{subscribed ? 'Pause subscription' : `Resume subscription`}
				</button>
				<button
					class="btn btn-sm pointer-coarse:min-h-11 pointer-coarse:min-w-11 {fastPath ? 'btn-primary' : 'btn-outline'}"
					onclick={toggleFastPath}
					disabled={!subscribed}
					aria-pressed={fastPath}
					data-testid="fromseq-fast-path"
				>
					{fastPath ? 'fromSeq stream' : 'Use the fromSeq stream'}
				</button>
				<span class="text-xs text-muted" data-testid="status">
					{#if subscribed && !streamLoaded}<span class="loading loading-spinner loading-xs" aria-hidden="true"></span>{/if}
					status: <strong>{displayStatus}</strong>
					{#if !subscribed}<span class="font-mono ml-2">({pausedFor()}s)</span>{/if}
				</span>
				{#if streamLoaded}
				<span class="ml-auto flex flex-wrap justify-end gap-2">
					<span class="badge badge-success badge-sm whitespace-nowrap" data-testid="tier-live">live: {tierCounts.live}</span>
					<span class="badge badge-info badge-sm whitespace-nowrap" data-testid="tier-rehydrate">rehydrate: {tierCounts.rehydrate}</span>
					<span class="badge badge-warning badge-sm whitespace-nowrap" data-testid="tier-fromseq">fromSeq: {tierCounts.fromSeq}</span>
					{#if tierCounts.replay > 0}
						<span class="badge badge-secondary badge-sm whitespace-nowrap" data-testid="tier-replay">replay: {tierCounts.replay}</span>
					{/if}
				</span>
				{/if}
			</div>
			<!-- One visible mapping from delivery path to on-row tag, in rest state. -->
			<p class="text-xs text-muted" data-testid="tier-legend">
				connected &rarr; <span class="badge badge-success badge-xs">live</span>;
				replay buffer &rarr; <span class="badge badge-secondary badge-xs">replay</span>;
				durable bridge &rarr; <span class="badge badge-warning badge-xs">fromSeq</span>;
				loader &rarr; <span class="badge badge-info badge-xs">rehydrate</span>
			</p>
			<div role="status" class:sr-only={!!state} id="fromseq-settings-status">
				{#if !state}
					<p class="text-xs text-muted" data-testid="fromseq-settings-status">
						{#if $settingsError}
							Replay settings are unavailable. {#if isTemporaryRefusal($settingsError)}Retrying automatically.{/if}
						{:else}
							Waiting for replay settings...
						{/if}
						{#if !subscribed}New events may stop while paused.{/if}
					</p>
				{/if}
			</div>
			{#if state && fastPath}
				<p class="text-xs text-muted" data-testid="fromseq-fast-hint">
					{#if !fastPathReady && subscribed}
						Waiting for the first live event so the fromSeq stream has a resume cursor...
					{:else if !subscribed}
						fromSeq stream paused. A 2-second gap fills through <code>delta.fromSeq</code>. {fromSeqHint}
					{:else}
						fromSeq stream ready. Pause for 2 seconds, then resume to see the gap fill tagged <code>fromSeq</code>.
					{/if}
				</p>
			{:else if state && fromSeqHint}
				<p class="text-xs text-muted" data-testid="fromseq-hint">{fromSeqHint}</p>
			{:else if state}
				<p class="text-xs text-muted">
					Replay buffer covers up to {state.storeRetain} events
					(roughly {state.storeRetain} seconds at 1Hz); a longer pause
					reloads through the loader. Switch to the fromSeq stream to
					fill gaps through <code>delta.fromSeq</code>.
				</p>
			{/if}
		</div>
	</section>

	{#if showReplayBanner}
		<div class="alert alert-info py-2 text-sm" data-testid="replay-banner">
			Filled <strong>{replayBurstCount}</strong> event{replayBurstCount === 1 ? '' : 's'}
			from the replay buffer. The <span class="badge badge-secondary badge-xs">replay</span> badge
			marks those rows and counts them separately from live delivery.
		</div>
	{/if}

	<!-- Events list -->
	<section class="card bg-base-100 border border-base-300" data-testid="events-section">
		<div class="card-body py-3 space-y-2">
			<h2 class="section-title card-title">Events{streamLoaded ? ` (${entries.length})` : ''}</h2>
			{#if !streamLoaded}
				<p class="text-sm" role="status">{subscribed ? 'Loading the event stream...' : 'Resume the subscription to load events.'}</p>
			{:else if entries.length === 0}
				<p class="text-muted text-sm" data-testid="events-empty">no events yet</p>
			{:else}
				<!--
					The bounded scroller only exists where it cannot capture a page
					scroll: a wide container AND a fine pointer. overscroll-contain
					alone was not enough - it stops the scroll chaining to the page
					but leaves a swipe over the list scrolling history instead of the
					page, with nothing on screen saying so.

					Both conditions matter. Narrow is the reported case, but a touch
					tablet is wide and still traps the swipe, so the pointer test is
					what actually removes the trap; the width test is what keeps a
					desktop window from growing an unbounded list. Where neither
					holds, the list flows and the page owns scrolling.
				-->
				<ul class="space-y-1 text-xs font-mono @2xl:pointer-fine:max-h-96 @2xl:pointer-fine:overflow-y-auto @2xl:pointer-fine:overscroll-contain" data-testid="events-list">
					{#each entries as e (e.id)}
						{@const tier = e.tier}
						<li class="grid grid-cols-[max-content_max-content_max-content] @sm:grid-cols-[max-content_max-content_max-content_minmax(0,1fr)] items-center gap-x-2 gap-y-1" data-testid="event-row" data-replayed={tier === 'replay'}>
							<span class="text-muted tabular-nums" data-testid="event-time" data-ts={e.ts}>{timeOf(e.ts)}</span>
							<span class="text-muted whitespace-nowrap text-right">#{e.seq}</span>
							<span class="badge badge-xs {tierBadgeClass(tier)}" data-testid={'event-tier-' + e.id}>{tier}</span>
							<span class="col-span-3 @sm:col-span-1 truncate" data-testid="event-message">{messageKind(e.message)}</span>
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	</section>

	<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2">
		<p>
			Default stream:
			<code>live.stream(topic, loader, &#123; replay: true &#125;)</code>.
			On resume, rows from the replay buffer carry the <code>replay</code>
			tag. A longer gap reloads the recent window through the loader.
			Those rows carry the <code>rehydrate</code> tag.
		</p>
		<p>
			fromSeq stream:
			<code>live.stream(topic, loader, &#123; delta: &#123; fromSeq &#125; &#125;)</code>,
			published with <code>&#123; seq &#125;</code> from the durable store's
			own counter. On resume, <code>delta.fromSeq(sinceSeq)</code> reads
			the missed events from that store and tags them <code>fromSeq</code>;
			a gap older than the store reloads through the loader.
		</p>
		<p>
			A stream resumes from its buffer or through <code>delta.fromSeq</code>,
			never both. The page renders each tag distinctly so you can see which
			path delivered each event.
		</p>
	</aside>
</div>
