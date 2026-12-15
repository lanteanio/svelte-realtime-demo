<!--
	/demos/pressure - live admission-shedding control panel.

	Four panels:
	- Current pressure readout (subscriberRatio / publishRate / memoryMB /
	  reason).
	- A 60-tick sparkline of publishRate over the last 30 seconds.
	- Load-generator controls + a simulate-shed button.
	- Recent shed decisions, fed by the realtime shedEvents stream.

	The connection-status badge is the layout's existing 5-state indicator
	(top-right of every page); when generateLoad pushes pressure high
	enough that ctx.shed fires, the entry's `source: 'real'` distinguishes
	it from `source: 'simulated'` in the log.
-->
<script>
	import { onMount } from 'svelte'
	import { pressureSnapshot, shedEvents, generateLoad, simulateShed, clearShedLog } from '$live/demos/pressure'
	import { status } from 'svelte-adapter-uws/client'
	import { confirmDestructive } from '$lib/confirm-destructive'
	import { PUBLISH_RATE_LIMIT } from '$lib/pressure-limits'

	const SPARK_WINDOW = 60

	let snap = $state(null)
	let history = $state(/** @type {Array<{ at: number, rate: number, source: string, instanceId: string | null }>} */ ([]))
	let shedRows = $state([])
	let busy = $state(false)
	let busyCount = $state(/** @type {number | null} */ (null))
	let lastBurst = $state(/** @type {{ count: number, ts: number, shed: boolean, reason: string, instanceId: string | null } | null} */ (null))
	let lastError = $state('')
	// Timer-driven so the confirmation actually expires; a render-time age
	// check only re-evaluates when the burst changes and never hides itself.
	let burstFresh = $state(false)
	let burstTimer

	onMount(() => {
		const offTick = pressureSnapshot.subscribe((v) => {
			if (!v) return
			snap = v
			if (v.sampleStatus !== 'stale' && v.sampleStatus !== 'unavailable' && typeof v.publishRate === 'number' && Number.isFinite(v.ts)) {
				const last = history.at(-1)
				const source = v.publishRateSource ?? 'adapter'
				if (last && (v.instanceId !== last.instanceId || source !== last.source)) history = []
				if (!history.length || v.ts > (last?.at ?? 0)) {
					history = [...history, { at: v.ts, rate: v.publishRate, source, instanceId: v.instanceId }].slice(-SPARK_WINDOW)
				}
			}
		})
		const offShed = shedEvents.subscribe((v) => { shedRows = v ?? [] })
		return () => { offTick(); offShed(); clearTimeout(burstTimer) }
	})

	const sparkMax = $derived(Math.max(1, ...history.map(({ rate }) => rate)))

	async function handleLoad(n) {
		if (busy) return
		busy = true
		busyCount = n
		lastError = ''
		try {
			const r = await generateLoad(n)
			lastBurst = { count: r.generated, ts: Date.now(), shed: r.shed, reason: r.reason, instanceId: r.instanceId }
			burstFresh = true
			clearTimeout(burstTimer)
			burstTimer = setTimeout(() => { burstFresh = false }, 4000)
		} catch (err) {
			lastError = err?.code ? `${err.code}: ${err.message ?? ''}` : (err?.message ?? String(err))
		} finally {
			busy = false
			busyCount = null
		}
	}
	async function handleSimulate() {
		lastError = ''
		try {
			await simulateShed()
		} catch (err) {
			lastError = err?.code ? `${err.code}: ${err.message ?? ''}` : (err?.message ?? String(err))
		}
	}
	async function handleClear() {
		if (!await confirmDestructive('Clear the shared shed log?')) return
		lastError = ''
		try {
			await clearShedLog()
		} catch (err) {
			lastError = err?.code ? `${err.code}: ${err.message ?? ''}` : (err?.message ?? String(err))
		}
	}

	function fmtTs(ts) { return new Date(ts).toLocaleTimeString() }
	function shortReplica(id) { return id ? id.slice(0, 8) : 'unavailable' }
	function reasonClass(r) {
		switch (r) {
			case 'MEMORY': return 'badge-error'
			case 'PUBLISH_RATE': return 'badge-warning'
			case 'SUBSCRIBERS': return 'badge-warning'
			default: return 'badge-success'
		}
	}
</script>

<div class="max-w-4xl mx-auto p-8 space-y-4">
	<header>

		<h1 class="page-title mt-2">Admission-shedding control panel</h1>
		<p class="text-sm text-muted mt-1">
			Live <code>platform.pressure</code> readout + in-page load
			generator. When pressure crosses the admission threshold,
			<code>ctx.shed('background')</code> returns true and the
			entry below shows the real reason. Use "Simulate shed" to
			demo the surface without driving real load.
		</p>
	</header>

	<!-- @2xl, not @3xl: a 768px container rung engages at a 783px viewport, so
	     the old md: (768px viewport) intent was lost at exactly 768. -->
	<div class="grid @2xl:grid-cols-2 gap-4" data-testid="pressure-columns">
		<div class="card bg-base-200">
			<div class="card-body py-3">
				<h2 class="section-title card-title">Current pressure</h2>
				<div role="status" aria-atomic="true" data-testid="sample-region"
					class:sr-only={snap && snap.sampleStatus !== 'stale' && snap.sampleStatus !== 'unavailable'}>
					{#if !snap || snap.sampleStatus === 'unavailable'}
						<p class="text-sm" data-testid="sample-status">
							{snap ? 'Pressure readings are unavailable. Waiting for the next sample.' : 'Waiting for the first pressure reading...'}
						</p>
					{:else if snap.sampleStatus === 'stale'}
						<p class="text-sm text-warning" data-testid="sample-status">
							Showing the last successful reading from {fmtTs(snap.ts)}.
						</p>
					{/if}
				</div>
				{#if snap && snap.sampleStatus !== 'unavailable'}
					<div class="flex items-center gap-3 flex-wrap">
						<span class="badge {snap.sampleStatus === 'stale' ? 'badge-ghost' : reasonClass(snap.reason)}" data-testid="reason">
							{snap?.reason ?? '...'}
						</span>
						<!-- 0.6: the composite 0..1 pressure scalar behind the reason enum -->
						<span class="text-xs text-muted">pressure</span>
						<progress
							class="progress progress-warning w-24"
							value={snap?.value ?? 0}
							max="1"
							data-testid="pressure-value"
							aria-label="Current pressure"
							title="composite pressure scalar (0..1)"
						></progress>
						<span class="text-xs font-mono tabular-nums" data-testid="pressure-scalar">{(snap?.value ?? 0).toFixed(2)} / 1.00</span>
						<span class="text-xs text-muted">
							WS: <span class="font-mono">{$status}</span>
						</span>
					</div>
					<!-- Four fixed columns fuse their labels when this card gets too
					     narrow; keyed on the content column, four-up waits until the
					     two-card row gives each stat real room. -->
					<dl class="grid grid-cols-2 @5xl:grid-cols-4 gap-2 text-xs mt-2">
						<div>
							<dt class="text-muted">subs/conn</dt>
							<dd class="font-bold tabular-nums" data-testid="subscriber-ratio">{(snap?.subscriberRatio ?? 0).toFixed(2)}</dd>
						</div>
						<div>
							<dt class="text-muted">{snap?.publishRateSource === 'generated-load-dev' ? 'generated/s' : 'publish/s'}</dt>
							<dd
								class="font-bold tabular-nums"
								data-testid="publish-rate"
								data-rate-source={snap?.publishRateSource ?? 'adapter'}
							>{(snap?.publishRate ?? 0).toFixed(0)}</dd>
						</div>
						<div>
							<dt class="text-muted">V8 arena used</dt>
							<dd class="font-bold tabular-nums" data-testid="heap-pct">{((snap?.heapPct ?? 0) * 100).toFixed(0)}%</dd>
						</div>
						<div>
							<dt class="text-muted">RSS MB</dt>
							<dd class="font-bold tabular-nums" data-testid="memory-mb">{(snap?.memoryMB ?? 0).toFixed(0)}</dd>
						</div>
						<div>
							<dt class="text-muted">backpressured</dt>
							<dd class="font-bold tabular-nums" data-testid="backpressured-conns" title="connections with a non-empty outbound socket buffer; maxBufferedBytes is the worst one">{snap?.backpressuredConnections ?? 0}</dd>
						</div>
						<div>
							<dt class="text-muted">max buffered</dt>
							<dd class="font-bold tabular-nums" data-testid="max-buffered">{((snap?.maxBufferedBytes ?? 0) / 1024).toFixed(0)}KB</dd>
						</div>
						<!-- Linux-only kernel signals (cgroup PSI + CFS quota); null
						     off-Linux and outside quota-limited cgroups, so the prod
						     deploy shows them while local dev on Windows/macOS hides
						     them. -->
						{#if snap?.psi != null}
							<div>
								<dt class="text-muted">PSI cpu-some</dt>
								<dd class="font-bold tabular-nums" data-testid="psi-cpu" title="pressure-stall: % of the last 10s some task waited on CPU">{(snap.psi.cpuSome10 ?? 0).toFixed(1)}%</dd>
							</div>
						{/if}
						{#if snap?.cpuThrottle != null}
							<div>
								<dt class="text-muted">CFS throttled</dt>
								<dd class="font-bold tabular-nums" data-testid="cpu-throttle" title="fraction of the sample window the process sat suspended by the scheduler quota">{((snap.cpuThrottle.throttledRatio ?? 0) * 100).toFixed(0)}%</dd>
							</div>
						{/if}
					</dl>
					<p class="text-xs text-muted mt-1">
						Leader replica <span class="font-mono">{shortReplica(snap.instanceId)}</span>
						reports subscriptions per connection on that worker. V8 arena occupancy can drop
						after garbage collection. The MEMORY signal measures distance to a memory limit.
					</p>
				{/if}
			</div>
		</div>

		<div class="card bg-base-200">
			<div class="card-body py-3">
				<h2 class="section-title card-title">
					{snap?.publishRateSource === 'generated-load-dev' ? 'generatedRate (dev)' : 'publishRate'}
					(last {SPARK_WINDOW} readings)
				</h2>
				{#if history.length}
					<p class="text-xs text-muted" data-testid="spark-scale">{sparkMax.toFixed(0)} events/s</p>
				{/if}
				<div class="flex items-end h-16 gap-px" data-testid="sparkline">
					{#each history as { at, rate }, i (at)}
						<!-- Zero samples stay a 1px baseline hairline; only real ticks get bars. -->
						<div
							class="flex-1 bg-primary"
							style:height="{rate === 0 ? 1 : Math.max(2, (rate / sparkMax) * 64)}px"
							style:opacity={0.5 + (i / Math.max(history.length, 1)) * 0.5}
						></div>
					{:else}
						<div class="text-muted text-xs">Waiting for first tick...</div>
					{/each}
				</div>
				{#if history.length}
					<p class="flex justify-between gap-2 text-xs text-muted" data-testid="spark-time">
						<span>0 events/s · {fmtTs(history[0].at)}</span><span>{fmtTs(history[history.length - 1].at)}</span>
					</p>
				{/if}
			</div>
		</div>
	</div>

	<div class="card bg-base-100 border border-base-300">
		<div class="card-body py-3">
			<h2 class="section-title card-title">Load generator</h2>
			<div class="flex flex-wrap gap-2 items-center">
				<!-- One action family, one hue - magnitude rides on the label; the
				     warning color stays reserved for Simulate shed. -->
				<button class="btn btn-sm btn-primary pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={() => handleLoad(100)} disabled={busy} data-testid="load-100">
					{busyCount === 100 ? 'sending +100...' : '+100'}
				</button>
				<button class="btn btn-sm btn-primary pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={() => handleLoad(1000)} disabled={busy} data-testid="load-1000">
					{busyCount === 1000 ? 'sending +1000...' : '+1000'}
				</button>
				<button class="btn btn-sm btn-primary pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={() => handleLoad(5000)} disabled={busy} data-testid="load-5000">
					{busyCount === 5000 ? 'sending +5000...' : '+5000 (cap)'}
				</button>
				<button class="btn btn-sm btn-warning pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={handleSimulate} data-testid="simulate-shed">
					Simulate shed
				</button>
			</div>
			<div role="status" aria-live="polite" aria-atomic="true" class={lastBurst && burstFresh ? '' : 'sr-only'}>
				{#if lastBurst && burstFresh}
					<p class="text-xs" data-testid="last-burst">
						sent +{lastBurst.count} events at {fmtTs(lastBurst.ts)}.
						Replica {shortReplica(lastBurst.instanceId)} {lastBurst.shed ? `shed background work (${lastBurst.reason}).` : 'kept background work.'}
					</p>
				{/if}
			</div>
			{#if lastError}
				<p class="text-xs text-error" data-testid="load-error">{lastError}</p>
			{/if}
			<p class="text-xs text-muted mt-2">
				Each button publishes N no-op events on
				<code>demos:pressure:noise</code>. Small bursts (&le;200)
				fire in one wire-batched call; larger bursts spread over
				~1.5s so the adapter's 1Hz pressure sampler observes a
				sustained rate across multiple windows. After the burst,
				the handler checks <code>ctx.shed('background')</code>;
				if it fires, a real shed event lands in the log below.
				The deployed cutoff is {PUBLISH_RATE_LIMIT.toLocaleString('en-US')} publishes per second per worker.
				A burst on an idle worker can complete below the cutoff. Simulate shed always adds a labeled example.
			</p>
		</div>
	</div>

	<div class="card bg-base-100 border border-base-300 min-h-[12rem]">
		<div class="card-body py-3">
			<!-- The clear control lives with the log it clears. -->
			<div class="flex items-center justify-between gap-2">
				<h2 class="section-title card-title">Shed log ({shedRows.length})</h2>
				<button class="btn btn-sm btn-outline btn-error pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={handleClear} disabled={shedRows.length === 0} data-testid="clear-shed">
					Clear shed log
				</button>
			</div>
			<p class="text-xs text-muted">Clearing removes the shared log for everyone. Other visitors won't see who cleared it.</p>
			<!-- Rows are a fixed 39rem grid; without a scroll container the
			     reason column - the payload the intro promises - clips off
			     phone viewports with no cue that it exists. -->
			<ul class="text-xs font-mono space-y-1 overflow-x-auto" data-testid="shed-log">
				{#if shedRows.length > 0}
					<li class="grid grid-cols-[6rem_10rem_8rem_10rem_5rem] gap-3 items-center text-[10px] uppercase tracking-wide text-muted">
						<span>time</span>
						<span>handler</span>
						<span>class</span>
						<span>reason</span>
						<span>source</span>
					</li>
				{/if}
				{#each shedRows as e (e.id)}
					<li class="grid grid-cols-[6rem_10rem_8rem_10rem_5rem] gap-3 items-center" data-testid="shed-row">
						<span class="text-muted">{fmtTs(e.ts)}</span>
						<span><span class="badge badge-xs">{e.handler}</span></span>
						<span class="text-muted">{e.class}</span>
						<span><span class="badge badge-error badge-xs">{e.reason}</span></span>
						<span><span class="badge badge-ghost badge-xs">{e.source}</span></span>
					</li>
				{:else}
					<li class="text-muted text-center py-4">No shed decisions yet. Use Simulate shed to see an example.</li>
				{/each}
			</ul>
		</div>
	</div>

	<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2">
		<p>
			Server: <code>live.admission</code> wired in <code>src/hooks.ws.js</code>
			classifies <code>background</code> handlers as sheddable on
			MEMORY / PUBLISH_RATE / SUBSCRIBERS pressure. Each handler
			opts in via <code>if (ctx.shed('background')) ...</code>.
		</p>
		<p>
			Live snapshot: <code>platform.pressure</code> getter sampled
			every 500ms and republished as a <code>set</code>-merge
			stream. In production, publishRate is computed by the adapter
			from the worker's actual publish frequency. Vite development
			has no pressure sampler, so a clearly labelled generatedRate
			meters only this page's load-generator events instead.
		</p>
	</aside>
</div>
