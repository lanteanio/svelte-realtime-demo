<!--
	/demos/schema-evolution: live.stream version + migrate hooks via
	subscribeAt.

	One stream registered at `version: 2` with `migrate: { 1: v1ToV2 }`.
	The left panel subscribes normally; the wire envelope carries no
	`schemaVersion`, so the loader's v2 payload comes back unchanged.
	The right panel uses `subscribeAt(counter, { schemaVersion: 1 })`
	from `svelte-realtime/testing/client`; the wire envelope claims
	`schemaVersion: 1`, and the server's migrate chain runs end-to-end
	on the loader output, stamping `provenance: 'migrate[1]'`.

	After increment, the affected row's `provenance` switches to
	`live` in the right panel (the live publish is a raw v2 event,
	merging into the migrated base for that key). Untouched rows keep
	their `migrate[1]` badge until they too receive a live publish.
	This matches the production reconnect semantics: migrate fires
	once on subscribe, then live updates flow through at the current
	version unchanged.
-->
<script>
	import { useVisitorIdentity } from '$lib/visitor-identity'
	import { onMount, onDestroy } from 'svelte'
	import {
		counter,
		myCounterState,
		incrementCounter,
		resetCounters
	} from '$live/demos/schema-evolution'
	import { subscribeAt } from 'svelte-realtime/testing/client'
	import { createNewestWins } from '$lib/newest-wins'
	import { confirmDestructive } from '$lib/confirm-destructive'

	const visitor = useVisitorIdentity()
	const me = $derived(visitor.current)

	// `subscribeAt` walks the testing-client wire path and reads
	// `__streamPath` off the stream object. The SSR stub for `$live/`
	// streams is a plain hydrate-readable without that metadata, so the
	// call must run client-only. Set up in onMount, tear down on
	// destroy. Bridge into a plain $state list for templating.
	/** @type {any} */
	let counterAsV1Store = $state(null)
	let v1List = $state([])
	let v1Off = null

	// Both panels display the NEWEST observation of each counter rather than the
	// last frame to arrive. The publishes carry absolute values from whichever
	// replica served the click, and crud merge replaces by key on arrival, so two
	// clicks on different replicas reach two clients in opposite orders and one of
	// them settles on the lower number permanently. See $lib/newest-wins for why
	// modifiedAt is the ordering key and seq cannot be.
	//
	// A gate per panel, not one shared: the same counter carries a different
	// provenance in each panel (loader/publish against migrate[1]), which is the
	// thing this page exists to show, and a shared gate would let one panel's rows
	// answer for the other's.
	const newestV1 = createNewestWins()
	const newestV2 = createNewestWins()
	let v2List = $state([])
	$effect(() => { v2List = newestV2($counter) })


	onMount(() => {
		counterAsV1Store = subscribeAt(counter, { schemaVersion: 1 })
		v1Off = counterAsV1Store.subscribe((v) => {
			v1List = newestV1(v)
		})
	})
	onDestroy(() => {
		v1Off?.()
	})

	let state = $state({
		serverVersion: 2,
		seedIds: ['alpha', 'beta', 'gamma'],
		migrateSource: '',
		migrateSample: null
	})

	// A swallowed failure here left an empty <pre> with no explanation and a
	// version chip still showing the CLIENT's default as though the server had
	// confirmed it - a readback of a value nobody fetched. Both now wait for
	// real state, and the failure says what happened.
	let stateLoaded = $state(false)
	let stateError = $state('')

	onMount(async () => {
		try {
			state = await myCounterState()
			stateLoaded = true
		} catch (err) {
			stateError = err?.code ? `${err.code}: ${err.message ?? ''}` : (err?.message ?? String(err))
		}
	})

	let busy = $state(false)
	let lastError = $state('')

	async function bump(id) {
		if (busy) return
		busy = true
		lastError = ''
		try {
			await incrementCounter(id)
		} catch (err) {
			lastError = err?.code ? `${err.code}: ${err.message ?? ''}` : (err?.message ?? String(err))
		} finally {
			busy = false
		}
	}

	async function reset() {
		if (busy) return
		if (!await confirmDestructive('Reset every shared schema-evolution counter?')) return
		busy = true
		lastError = ''
		try {
			await resetCounters()
		} catch (err) {
			lastError = err?.message ?? String(err)
		} finally {
			busy = false
		}
	}

	let introOpen = $state(false)

	function provenanceBadge(prov) {
		return prov === 'migrate[1]' ? 'badge-warning' : 'badge-info'
	}
</script>

<div class="max-w-4xl mx-auto p-8 space-y-4">
	<header>

		<h1 class="page-title mt-2">Schema evolution: subscribe-time migrate hooks</h1>
		<!-- At 320-360 the first screen held the h1 and seven lines of
		     inline-code-heavy prose and nothing else: no panel, no counter, no
		     button, so a phone visitor met a wall of spec and no evidence the
		     page was live. Clamped to three lines until the container has room,
		     with the rest one tap away rather than removed. -->
		<p
			class="text-sm text-muted mt-1 @2xl:line-clamp-none"
			class:line-clamp-3={!introOpen}
			data-testid="intro"
			data-clamped={!introOpen}
		>
			One stream registered at <code>version: 2</code> with
			<code>migrate: &#123; 1: v1ToV2 &#125;</code>. Left panel subscribes
			normally (no <code>schemaVersion</code> on the wire, loader output
			passes through). Right panel uses
			<code>subscribeAt(counter, &#123; schemaVersion: 1 &#125;)</code>
			from <code>svelte-realtime/testing/client</code> - the server's
			<code>migrate[1]</code> runs end-to-end on the initial subscribe
			response. Increment a counter and watch its badge switch to
			<code>live</code> in both panels. The server publishes the v2 row
			and merges it by key into each panel.
		</p>
		<button
			class="text-xs link text-muted mt-1 @2xl:hidden"
			onclick={() => { introOpen = !introOpen }}
			data-testid="intro-toggle"
		>
			{introOpen ? 'Show less' : 'Show more'}
		</button>
	</header>

	<!-- Two panels side by side -->
	<section class="grid @2xl:grid-cols-2 @2xl:grid-rows-[auto_auto_1fr] gap-4" data-testid="panels">
		<div class="card bg-base-100 border border-base-300 @2xl:row-span-3 @2xl:grid @2xl:grid-rows-subgrid" data-testid="v2-panel">
			<!-- daisyUI card-body gives its <p> flex-grow, so in the equal-height
			     grid the description stretched and bottom-anchored the rows. At the
			     tablet rung the right panel wraps its labels onto two lines, so the
			     left panel opened a blank band and Alpha/Beta/Gamma sat at different
			     heights in the two panels - which is exactly the row-to-row
			     comparison a side-by-side layout promises. -->
			<!-- Below the two-column rung the description is drawn after the
			     rows (`order-last`), so the only text between the page intro and
			     the first live row is this panel's heading. That keeps a live
			     row on the first screen of a 320x568 phone even where a wide
			     system font runs the heading to three lines. The gap is `gap-4`
			     rather than sibling margins so the spacing stays even whichever
			     order the children are drawn in. -->
			<div class="card-body py-3 gap-4 justify-start @2xl:grid @2xl:grid-rows-subgrid @2xl:row-span-3 @2xl:gap-2">
				<h2 class="section-title card-title">Live (v2): subscribed normally</h2>
				<p class="text-xs text-muted grow-0 order-last @2xl:order-none">no <code>schemaVersion</code> on the wire; migrate chain skipped.</p>
				<ul class="space-y-2" data-testid="v2-list">
					{#each v2List as c (c.id)}
						<li class="flex items-center gap-2" data-testid="v2-card">
							<span class="inline-block w-3 h-3 rounded shrink-0" style:background={c.color}></span>
							<span class="text-sm font-medium" data-testid="v2-label">{c.label}</span>
							<span class="badge badge-xs {provenanceBadge(c.provenance)}" data-testid="v2-provenance">{c.provenance}</span>
							<span class="ml-auto font-mono" data-testid="v2-value-{c.id}">{c.value}</span>
						</li>
					{:else}
						<li class="text-muted text-xs" data-testid="v2-empty">loading...</li>
					{/each}
				</ul>
			</div>
		</div>

		<div class="card bg-base-100 border border-base-300 @2xl:row-span-3 @2xl:grid @2xl:grid-rows-subgrid" data-testid="v1mig-panel">
			<div class="card-body py-3 gap-4 justify-start @2xl:grid @2xl:grid-rows-subgrid @2xl:row-span-3 @2xl:gap-2">
				<h2 class="section-title card-title">subscribeAt &#123; schemaVersion: 1 &#125;: migrate chain ran</h2>
				<p class="text-xs text-muted grow-0 order-last @2xl:order-none">wire envelope claims v1; server runs <code>migrate[1]</code> on the loader output.</p>
				<ul class="space-y-2" data-testid="v1mig-list">
					{#each v1List as c (c.id)}
						<li class="flex items-center gap-2" data-testid="v1mig-card">
							<span class="inline-block w-3 h-3 rounded shrink-0" style:background={c.color}></span>
							<span class="text-sm font-medium" data-testid="v1mig-label">{c.label}</span>
							<span class="badge badge-xs {provenanceBadge(c.provenance)}" data-testid="v1mig-provenance-{c.id}">{c.provenance}</span>
							<span class="ml-auto font-mono" data-testid="v1mig-value-{c.id}">{c.value}</span>
						</li>
					{:else}
						<li class="text-muted text-xs" data-testid="v1mig-empty">loading...</li>
					{/each}
				</ul>
			</div>
		</div>
	</section>

	<!-- Identity and server version follow the panels instead of sitting in
	     the header: the line wraps to two at phone widths, and the height
	     above the panels is what decides whether a live row reaches the
	     first screen of a phone. -->
	{#if visitor.confirmed && me}
		<p class="text-xs text-muted">
			Watching as
			<span class="inline-block w-2 h-2 rounded-full align-middle" style:background={me.color}></span>
			<strong>{me.name}</strong>
			<span class="font-mono">({me.id.slice(0, 8)})</span>
			{#if stateLoaded}
				<span class="ml-2 badge badge-sm badge-outline" data-testid="server-version">server version: {state.serverVersion}</span>
			{/if}
		</p>
	{/if}

	<!-- Increment controls -->
	<section class="card bg-base-200" data-testid="controls-section">
		<div class="card-body py-3 space-y-2">
			<h2 class="section-title card-title">Bump a counter</h2>
			<div class="flex flex-wrap gap-2 items-center">
				{#each state.seedIds as id (id)}
					<button
						class="btn btn-sm btn-primary"
						onclick={() => bump(id)}
						disabled={busy}
						data-testid={'bump-' + id}
					>
						Increment {id}
					</button>
				{/each}
				<button
					class="btn btn-sm btn-outline btn-error ml-auto"
					onclick={reset}
					disabled={busy}
					data-testid="reset"
				>
					Reset all
				</button>
			</div>
			<p class="text-xs text-muted">Reset clears the counters for everyone. Other visitors won't see who reset them.</p>
			{#if lastError}
				<p class="text-xs text-error" data-testid="error">{lastError}</p>
			{/if}
		</div>
	</section>

	<!-- Migrate config snippet -->
	<section class="card bg-base-100 border border-base-300">
		<div class="card-body py-3 space-y-2">
			<h2 class="section-title card-title">Stream registration</h2>
			{#if stateError}
				<p class="text-xs text-error" data-testid="state-error">
					Could not load the stream registration ({stateError}). The
					teaching snippet and the server version come from the same
					call, so both are withheld rather than guessed at.
				</p>
			{:else if stateLoaded}
				<pre class="text-xs font-mono bg-base-200 p-3 rounded overflow-x-auto whitespace-pre" data-testid="migrate-source">{state.migrateSource}</pre>
				{#if state.migrateSample}
					<!-- The two panels render identical rows, so the only visible
					     difference was a badge and the migration itself was
					     nowhere on the page: the visitor was asked to verify that
					     one ran without ever seeing what it transformed. This is
					     the real `v1ToV2` applied to a real v1-shaped row on the
					     server, so it cannot drift from the code it documents. -->
					<h3 class="subsection-title text-muted pt-2">What <code>migrate[1]</code> does to a row</h3>
					<div class="grid @2xl:grid-cols-2 gap-2" data-testid="migrate-sample">
						<div>
							<div class="text-xs text-muted mb-1">v1 row, as a v1 client stored it</div>
							<pre class="text-xs font-mono bg-base-200 p-2 rounded overflow-x-auto" data-testid="migrate-sample-before">{JSON.stringify(state.migrateSample.before, null, 2)}</pre>
						</div>
						<div>
							<div class="text-xs text-muted mb-1">after <code>migrate[1]</code>, as this page receives it</div>
							<pre class="text-xs font-mono bg-base-200 p-2 rounded overflow-x-auto" data-testid="migrate-sample-after">{JSON.stringify(state.migrateSample.after, null, 2)}</pre>
						</div>
					</div>
				{/if}
			{:else}
				<!-- Three states, not two. Before this, a call that had not
				     answered YET and a call that had failed both rendered the
				     same empty code box, which is the shape the reader cannot
				     tell from a demo with nothing to show. -->
				<p class="text-xs text-muted" data-testid="state-pending">Loading the registration...</p>
			{/if}
		</div>
	</section>

	<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2">
		<p>
			Server: every subscribe-batch wire frame carries an optional
			<code>schemaVersion</code>. When set and less than the stream's
			<code>version</code>, <code>_executeStreamRpc</code> runs
			<code>_migrateData(loaderOutput, fromVersion, toVersion, migrateFns)</code>
			on the response payload. The chain composes forward through
			every <code>migrate[N]</code> in the registered map until it
			reaches the current version.
		</p>
		<p>
			Client: <code>_schemaVersion</code> is closure-local in each
			stream subscription, set only by server responses. Production
			code can never present a stale <code>schemaVersion</code> from
			a fresh tab. The <code>subscribeAt</code> helper from
			<code>svelte-realtime/testing/client</code> takes a stream and an
			explicit <code>schemaVersion</code>, walks the same wire path
			as a real reconnecting stale client, and returns a parallel
			Svelte store.
		</p>
		<p>
			<strong>Production code never imports <code>/testing/client</code>.</strong>
			The path is a loud signal that this is a debug / demo
			affordance.
		</p>
	</aside>
</div>
