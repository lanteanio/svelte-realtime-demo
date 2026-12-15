<!--
	/demos/chaos - deterministic chaos with seed + drop rate.

	Pick a seed and a drop rate. Click Start. The strip below paints
	one cell per server tick (10/sec): green = delivered, red =
	dropped. Same (seed, dropRate) pair always produces the same
	pattern. Stop, change one of the inputs, Start again - watch
	the pattern shift. Reproduce by re-entering the same seed.

	This is the property `createTestEnv({ chaos: { dropRate, seed } })`
	gives you in realtime's test harness. The page is a runtime
	teaching aid; the real harness lives in `svelte-realtime/testing`.
-->
<script>
	import { onMount } from 'svelte'
	import { on, setTopicManaged } from 'svelte-adapter-uws/client'
	import { CHAOS_RUN_TOPIC } from '$lib/chaos-feedback'
	import { chaosTicks, startChaos, stopChaos, myChaosState } from '$live/demos/chaos'

	let seedInput = $state('1234')
	let dropRate = $state(0.3)
	// Wait for the initial read before accepting a start. Its reply could
	// otherwise overwrite a newer run or expose Start while a run is live.
	let busy = $state(true)
	let actionError = $state(null)

	let ticks = $state([])

	// The reproducibility claim is "the same seed paints the same pattern",
	// and checking it used to mean remembering 60 random cells. The run the
	// server actually accepted is kept (its own rounded seed, not the input
	// box), and pinned on stop so the next run has something to line up
	// against - cell for cell, because both strips always lay out 60 slots.
	const STRIP_SLOTS = 60
	let activeRun = $state(null)
	let stoppedRunId = $state(null)
	const running = $derived(activeRun !== null)
	let previousRun = $state(null)
	let openingDecisions = $state([])
	// A snapshot can arrive on either side of the first live tick.
	const lastTick = $derived(ticks.at(-1))
	const pinnedOpening = $derived(openingDecisions.length && openingDecisions[0].runId === previousRun?.runId
		? previousRun : null)
	const progress = $derived(
		activeRun && (activeRun.runId !== lastTick?.runId || activeRun.tickN > lastTick.tickN)
			? activeRun : lastTick ?? pinnedOpening
	)
	// A stopped run stays pinned above the live strip when the shared stream moves on.
	const showOpeningDecisions = $derived(
		activeRun !== null || (openingDecisions.length > 0 && openingDecisions[0].runId === progress?.runId)
	)
	const displayedDecisions = $derived(showOpeningDecisions ? openingDecisions : ticks)

	$effect(() => {
		if (!activeRun) return
		if (activeRun.runId === stoppedRunId) return finishRun(stoppedRunId)
		if (lastTick && lastTick.runId !== activeRun.runId) {
			// A different tab started a new run. Follow it as an observer.
			activeRun = null
			openingDecisions = []
			return
		}
		if (openingDecisions.length >= STRIP_SLOTS) return
		const capturedThrough = openingDecisions.at(-1)?.tickN ?? 0
		const next = ticks.filter(tick => tick.runId === activeRun.runId && tick.tickN > capturedThrough && tick.tickN <= STRIP_SLOTS)
		if (next.length) openingDecisions = [...openingDecisions, ...next]
	})

	$effect(() => {
		const off = chaosTicks.subscribe((v) => { ticks = v ?? [] })
		return () => off()
	})

	function activate(run) {
		const { runId, seed, dropRate, tickN = 0, deliveredN = 0 } = run
		if (lastTick?.runId !== runId) ticks = []
		activeRun = { runId, seed, dropRate, tickN, deliveredN }
		openingDecisions = run.openingDecisions ?? []
	}

	onMount(() => {
		// Listen before requesting the snapshot. A peer can stop the run
		// while that reply is in flight.
		setTopicManaged(CHAOS_RUN_TOPIC)
		const off = on(CHAOS_RUN_TOPIC).subscribe(event => {
			if (event?.event !== 'stopped') return
			stoppedRunId = event.data.runId
			finishRun(stoppedRunId)
		})
		void restoreRun()
		return off
	})

	async function restoreRun() {
		try {
			const s = await myChaosState()
			if (s?.running) {
				activate(s)
				seedInput = String(s.seed)
				dropRate = s.dropRate
			}
		} catch (err) {
			actionError = `Could not read chaos state: ${err?.message ?? err}`
		} finally { busy = false }
	}

	async function handleStart() {
		if (busy) return
		busy = true
		actionError = null
		try {
			const r = await startChaos({ seed: seedInput, dropRate })
			if (r.ok) {
				activate(r)
			} else {
				// A refused start used to leave a dead button and no account of
				// itself; the server's reason is the only thing that can tell a
				// bad seed apart from a broken demo.
				actionError = `Could not start: ${r.error ?? 'the server refused the run'}`
			}
		} catch (err) {
			actionError = `Could not start: ${err?.message ?? err}`
		} finally { busy = false }
	}

	function finishRun(runId) {
		if (activeRun?.runId !== runId) return
		// An empty run has nothing to compare against. Keep the last pin.
		if (openingDecisions.length) {
			previousRun = { ...activeRun, tickN, deliveredN, cells: openingDecisions }
		}
		activeRun = null
	}

	async function handleStop() {
		if (busy || !activeRun) return
		const runId = activeRun.runId
		busy = true
		actionError = null
		try {
			const r = await stopChaos(runId)
			if (r?.ok === false) {
				actionError = `Could not stop: ${r.error ?? 'the server refused'}`
				return
			}
			finishRun(runId)
		} catch (err) {
			actionError = `Could not stop: ${err?.message ?? err}`
		} finally { busy = false }
	}

	function preset(seed, drop) {
		seedInput = String(seed)
		dropRate = drop
	}

	function randomSeed() {
		seedInput = String(Math.floor(Math.random() * 1_000_000))
	}

	const tickN = $derived(progress?.tickN ?? 0)
	const deliveredN = $derived(progress?.deliveredN ?? 0)
	const empiricalDrop = $derived(tickN > 0 ? 1 - deliveredN / tickN : 0)
</script>

<div class="max-w-3xl mx-auto p-8 space-y-4">
	<header>

		<h1 class="page-title mt-2">Deterministic chaos</h1>
		<p class="text-sm text-muted mt-1">
			Seed + drop rate fully determines the decision sequence.
			Same inputs, same green/red pattern. Use it in tests
			(<code>createTestEnv(&#123; chaos: &#123; dropRate, seed &#125; &#125;)</code>) to
			reproduce specific failure paths deterministically.
		</p>
	</header>

	<div class="card bg-base-200">
		<div class="card-body py-3 space-y-3">
			<div class="flex flex-wrap gap-3 items-end">
				<label class="flex flex-col gap-1">
					<span class="text-muted text-xs">Seed (whole number)</span>
					<!-- Compact dress on fine pointers, 44px floor where taps land.
					     Every seed this page produces is a number, so ask for the
					     digit keypad rather than the full alphabet. -->
					<input
						class="input input-bordered input-sm w-32 font-mono pointer-coarse:min-h-11"
						inputmode="numeric"
						bind:value={seedInput}
						disabled={busy || running}
						data-testid="seed-input"
					/>
				</label>
				<label class="flex flex-col gap-1 flex-1 min-w-[12rem]">
					<span class="text-muted text-xs">Drop rate ({(dropRate * 100).toFixed(0)}%)</span>
					<input
						type="range"
						class="range range-sm pointer-coarse:range-lg pointer-coarse:min-h-11"
						min="0" max="1" step="0.01"
						bind:value={dropRate}
						disabled={busy || running}
						data-testid="drop-rate-input"
					/>
				</label>
				{#if running}
					<button class="btn btn-sm btn-error pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={handleStop} disabled={busy} data-testid="stop-button">
						Stop
					</button>
				{:else}
					<button class="btn btn-sm btn-primary pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={handleStart} disabled={busy} data-testid="start-button">
						Start
					</button>
				{/if}
			</div>
			<div class="flex flex-wrap gap-2 text-xs">
				<span class="text-muted">Presets:</span>
				<button class="btn btn-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={() => preset(1234, 0.3)} disabled={busy || running} data-testid="preset-1234">seed 1234, 30%</button>
				<button class="btn btn-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={() => preset(7777, 0.5)} disabled={busy || running} data-testid="preset-7777">seed 7777, 50%</button>
				<button class="btn btn-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={() => preset(42, 0.1)} disabled={busy || running} data-testid="preset-42">seed 42, 10%</button>
				<!-- Same chip dress as the presets beside it: borderless read as
				     plain text, so the quickest path to a new pattern looked
				     unpressable. -->
				<button class="btn btn-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={randomSeed} disabled={busy || running} data-testid="random-seed">random seed</button>
			</div>
			{#if actionError}
				<p class="text-xs text-error" data-testid="chaos-action-error">{actionError}</p>
			{/if}
		</div>
	</div>

	{#snippet decisionCells(cells, prefix)}
		{#each cells as c (c.id)}
			<!-- 60 cells + 59 hairline gaps must fit the ~240px card at the
			     320px rung; 2px is the floor that keeps one unclipped row. -->
			<div
				class="flex-1 min-w-[2px]"
				class:bg-success={!c.dropped}
				class:bg-error={c.dropped}
				class:opacity-50={c.dropped}
				title={`#${c.tickN} ${c.dropped ? 'DROPPED' : 'kept'} roll=${c.roll}`}
				data-testid={`${prefix}${c.dropped ? 'tick-dropped' : 'tick-kept'}`}
			></div>
		{/each}
		<!-- Unpainted slots stay open so a pinned run and a live one share one
		     geometry: cell n is at the same x in both rows, which is what makes
		     "the same seed paints the same pattern" checkable by eye. -->
		{#each Array.from({ length: Math.max(0, STRIP_SLOTS - cells.length) }) as _, i (i)}
			<div class="flex-1 min-w-[2px] bg-base-300/40"></div>
		{/each}
	{/snippet}

	<div class="card bg-base-100 border border-base-300">
		<div class="card-body py-3 space-y-2">
			{#if previousRun}
				<div class="space-y-1" data-testid="previous-run">
					<div class="flex flex-wrap justify-between gap-x-4 gap-y-1 text-xs">
						<span class="text-muted" data-testid="previous-caption">
							Previous run - seed {previousRun.seed}, {(previousRun.dropRate * 100).toFixed(0)}% drop rate
						</span>
						<span class="font-mono text-muted">{previousRun.cells.length} decisions, pinned</span>
					</div>
					<div class="flex gap-px h-6 items-stretch" data-testid="previous-strip">
						{@render decisionCells(previousRun.cells, 'prev-')}
					</div>
				</div>
			{/if}
			<!-- Two whole blocks that wrap, not two columns that collide: at 320
			     these used to interleave into a single garbled line. -->
			<div class="flex flex-wrap justify-between gap-x-4 gap-y-1 text-xs">
				<span class="text-muted" data-testid="decisions-label">Decisions ({displayedDecisions.length} of {showOpeningDecisions ? 'first' : 'last'} {STRIP_SLOTS})</span>
				<span class="font-mono text-muted" data-testid="counters">
					{deliveredN}/{tickN} delivered ({(empiricalDrop * 100).toFixed(0)}% empirical drop)
				</span>
			</div>
			<div class="flex gap-px h-10 items-stretch" data-testid="decision-strip">
				{#if displayedDecisions.length}
					{@render decisionCells(displayedDecisions, '')}
				{:else}
					<div class="text-xs text-muted self-center mx-auto">
						{running ? 'Waiting for first tick...' : 'Click Start to begin.'}
					</div>
				{/if}
			</div>
			{#if previousRun && activeRun}
				<p class="text-xs text-muted" data-testid="compare-hint">
					{#if activeRun.seed === previousRun.seed && activeRun.dropRate === previousRun.dropRate}
						Same seed and drop rate as the pinned run - the two rows should
						paint identically, cell for cell.
					{:else}
						Seed {activeRun.seed} at {(activeRun.dropRate * 100).toFixed(0)}% against the
						pinned {previousRun.seed} at {(previousRun.dropRate * 100).toFixed(0)}% - the two
						rows should diverge.
					{/if}
				</p>
			{/if}
		</div>
	</div>

	<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2">
		<p>
			Server: per-user state holds <code>seed</code>,
			<code>dropRate</code>, and a Mulberry32 PRNG seeded by it.
			Every 100ms the ticker advances the PRNG, decides drop, and
			publishes a tick record (always - the
			<code>dropped</code> flag is the decision, not the wire
			outcome).
		</p>
		<p>
			Reproducibility check: click Stop and the first 60 decisions stay pinned
			above the live strip. Start again with the same seed and drop
			rate and the new row paints the pinned one cell for cell;
			change the seed and the two rows diverge from the first
			decision. That is the property a test relies on when asserting
			"this scenario causes this bug." The pin is this tab's own
			memory, so reloading clears it.
		</p>
	</aside>
</div>
