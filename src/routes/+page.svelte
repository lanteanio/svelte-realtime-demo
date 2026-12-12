<!--
	Home page - board list with create form.

	Boards are sorted by activity: boards with the most users online
	appear first. Boards with equal presence are sorted by most
	recently active. This way the most interesting boards bubble up.

	Creating a board: type a name, hit Create. The RPC runs over
	WebSocket, generates a random slug, inserts into the database,
	and publishes a 'created' event. Every other user's board list
	updates instantly. Then we navigate to the new board.
-->
<script>
	import { DEMOS, DEMO_GROUPS } from '$lib/demo-catalog'
	import { boardCounts } from '$live/gallery'
	import { retryRefusedStream } from '$lib/refusal-retry'
	import { boards, createBoard } from '$live/boards'
	import { goto } from '$app/navigation'
	import { flip } from 'svelte/animate'
	import BoardCard from '$lib/components/BoardCard.svelte'

	let newTitle = $state('')
	let createError = $state('')
	let creating = $state(false)

	// A count refused during an admission cooldown subscribes again after it.
	const liveCounts = retryRefusedStream(boardCounts)
	const presenceCounts = $derived(Object.fromEntries(($liveCounts ?? []).map(row => [row.id, row.count])))

	// The sort key is a settled copy of the live counts. Sorting straight
	// off presence let a row jump out from under an aiming cursor the
	// instant someone else joined; the delay collects a burst of arrivals
	// into one move, and the flip animation below makes that move
	// readable as motion rather than a teleport.
	let settledCounts = $state({})
	let settleTimer
	$effect(() => {
		const snapshot = { ...presenceCounts }
		clearTimeout(settleTimer)
		settleTimer = setTimeout(() => (settledCounts = snapshot), 400)
		return () => clearTimeout(settleTimer)
	})

	const sortedBoards = $derived.by(() => {
		const list = $boards
		if (!list) return undefined
		return [...list].sort((a, b) => {
			const countA = settledCounts[a.board_id] || 0
			const countB = settledCounts[b.board_id] || 0
			if (countA !== countB) return countB - countA
			const timeA = new Date(a.last_activity).getTime() || 0
			const timeB = new Date(b.last_activity).getTime() || 0
			return timeB - timeA
		})
	})

	const canCreate = $derived(newTitle.trim().length > 0 && !creating)

	async function handleCreate(e) {
		e.preventDefault()
		if (!canCreate) return
		// idempotencyKey: a double-click or flaky-reconnect retry with the
		// same key returns the same board instead of creating duplicates.
		const idempotencyKey = crypto.randomUUID()
		creating = true
		createError = ''
		try {
			const board = await createBoard.with({ idempotencyKey })(newTitle)
			newTitle = ''
			goto(`/board/${board.slug}`)
		} catch (error) {
			createError = error?.message ?? 'Could not create the board'
		} finally {
			creating = false
		}
	}

	let demoFilter = $state('')

	function stripTags(s) {
		return s.replace(/<[^>]*>/g, '')
	}

	const filteredDemos = $derived.by(() => {
		const q = demoFilter.trim().toLowerCase()
		if (!q) return DEMOS
		return DEMOS.filter((d) => {
			const hay = (d.slug + ' ' + d.title + ' ' + stripTags(d.desc)).toLowerCase()
			return hay.includes(q)
		})
	})
</script>

<main class="max-w-xl 2xl:max-w-5xl mx-auto p-8">
	<header class="mb-10 2xl:max-w-xl 2xl:mx-auto">
		<h1 class="page-title mb-2">Realtime for SvelteKit, running live</h1>
		<p class="text-sm text-muted">
			A working playground for
			<a class="link" href="https://github.com/lanteanio/svelte-realtime" target="_blank" rel="noopener" data-testid="framing-link-realtime">svelte-realtime</a>
			and
			<a class="link" href="https://github.com/lanteanio/svelte-adapter-uws" target="_blank" rel="noopener" data-testid="framing-link-adapter">svelte-adapter-uws</a>:
			one shared sticky-note board, plus {DEMOS.length} focused reproducers that each isolate a
			single primitive. Everything here syncs over WebSocket between every open tab. No login.
		</p>
	</header>

	<section aria-labelledby="boards-heading" data-testid="home-boards">
		<h2 class="section-title mb-2" id="boards-heading">Boards</h2>
		<p class="text-sm text-muted mb-6">Boards you create expire after one hour of inactivity. The shared example stays open and removes notes after 24 hours.</p>

		<form onsubmit={handleCreate} class="flex gap-2 mb-6">
			<label class="sr-only" for="new-board-name">New board name</label>
			<input
				id="new-board-name"
				class="input flex-1"
				bind:value={newTitle}
				placeholder="New board name..."
				maxlength="100"
			/>
			<button type="submit" class="btn btn-primary" disabled={!canCreate} data-testid="create-board">
				{#if creating}
					<span class="loading loading-spinner loading-xs"></span>
				{/if}
				Create
			</button>
		</form>
		{#if createError}<p class="text-error" role="alert">{createError}</p>{/if}

		{#if sortedBoards === undefined}
			<div class="flex justify-center py-8">
				<span class="loading loading-spinner"></span>
			</div>
		{:else}
			<div class="grid gap-3 2xl:grid-cols-2">
				{#each sortedBoards as board (board.board_id)}
					<!-- min-w-0 rides on the animation wrapper because it, not the
					     card, is now the grid item; without it the track sizes to
					     the title's intrinsic width and truncation never engages. -->
					<div class="min-w-0" animate:flip={{ duration: 220 }}>
						<BoardCard {board} count={presenceCounts[board.board_id] ?? 0} />
					</div>
				{/each}
				{#if sortedBoards.length === 0}
					<p class="text-center text-muted py-8 2xl:col-span-2">No boards yet. Create the first one.</p>
				{/if}
			</div>
		{/if}
	</section>

	<section class="mt-12" aria-labelledby="demos-heading" data-testid="home-demos">
		<h2 class="section-title mb-2" id="demos-heading">Demos</h2>
		<p class="text-sm text-muted mb-6">Each tile shows the compatible <code>svelte-realtime</code> version range for that demo.</p>
		<div class="flex items-center gap-2 mb-3">
			<input
				type="search"
				class="input input-sm input-bordered flex-1"
				placeholder="Filter demos (try 'lock', 'push', 'cron')..."
				aria-label="Filter demos"
				bind:value={demoFilter}
				data-testid="demos-filter"
				autocomplete="off"
			/>
			<span class="text-xs text-muted tabular-nums" data-testid="demos-filter-count">
				{filteredDemos.length} / {DEMOS.length}
			</span>
		</div>
		{#snippet tile(d)}
			<li class="min-w-0">
				<a href="/demos/{d.slug}" class="card card-compact bg-base-200 hover:bg-base-300 transition-colors relative h-full" data-testid="demos-tile-{d.slug}">
					<div class="card-body">
						<span class="badge badge-xs badge-outline absolute top-2 right-2 normal-case font-mono" data-testid="tile-version">{d.since ?? '^0.5'}</span>
						<div class="font-semibold pr-12" data-testid="tile-title">{d.title}</div>
						<div class="text-xs text-muted" data-testid="tile-desc">{@html d.desc}</div>
					</div>
				</a>
			</li>
		{/snippet}

		<!-- Filtering flattens the sections: a query already names the
		     capability, so the clusters would only fragment the results. -->
		<ul class="grid gap-2 2xl:grid-cols-2" data-testid="demos-list">
			{#if demoFilter.trim()}
				{#each filteredDemos as d (d.slug)}
					{@render tile(d)}
				{:else}
					<li class="text-muted text-sm text-center py-6 2xl:col-span-2" data-testid="demos-empty">
						No demos match "{demoFilter}".
					</li>
				{/each}
			{:else}
				{#each DEMO_GROUPS as section (section.label)}
					<li class="2xl:col-span-2 mt-3 first:mt-0">
						<h3 class="subsection-title uppercase tracking-wide text-muted" data-testid="demos-home-group">{section.label}</h3>
					</li>
					{#each section.demos as d (d.slug)}
						{@render tile(d)}
					{/each}
				{/each}
			{/if}
		</ul>
	</section>
</main>
