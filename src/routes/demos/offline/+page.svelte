<!--
	/demos/offline - durable offline queue with idempotent replay.

	The wow flow to film:

	1. DevTools > Network > Offline (or kill the network). Post three
	   entries. Nothing errors: each call queues and the "queued edits"
	   counter climbs to 3.

	2. RELOAD THE TAB while still offline. The queue survives - the
	   three mutations were persisted to IndexedDB, scoped to this
	   identity via persistKey.

	3. Go back online. `uploading` flips true while the drain replays,
	   the three entries land in the list EXACTLY once (every persisted
	   mutation carries an idempotency key; the server's live.idempotent
	   wrapper answers a duplicate with the original result), and the
	   checkpoint readout advances.

	Mechanism: configure({ offline: { queue, persist, persistKey } })
	turns queueing on; pendingMutations / uploading / offlineCheckpoint()
	are the consumer surface this page renders.
-->
<script>
	import { untrack } from 'svelte'
	import { useVisitorIdentity } from '$lib/visitor-identity'
	import { pendingMutations, uploading, offlineCheckpoint } from 'svelte-realtime/client'
	import { connect, status } from 'svelte-adapter-uws/client'
	import { connectionState, isOffline } from '$lib/offline-connection'
	import { configureApp } from '$lib/configure-app'
	import { entriesStream, addEntry } from '$live/demos/offline'
	import { browser } from '$app/environment'

	const client = connect()

	let { data } = $props()
	const visitor = useVisitorIdentity()
	const me = $derived(visitor.current)

	// configureApp() keeps the app-wide options (resume grace, protocol
	// version) while adding the offline queue. Enabling the queue here
	// means every RPC in the tab gains offline queueing once this page has
	// been visited - acceptable for a demo gallery, and exactly how a real
	// app would wire it (once, at startup). persistKey scopes the
	// IndexedDB queue to this identity so one browser profile never
	// replays another login's mutations.
	configureApp({
		offline: {
			queue: true,
			persist: true,
			persistKey: untrack(() => data.identity.id),
			maxQueue: 100
		}
	})

	let entries = $state([])
	$effect(() => {
		const off = entriesStream.subscribe((v) => { entries = Array.isArray(v) ? v : [] })
		return () => off()
	})

	// offlineCheckpoint() is a plain function, not a store; re-read it
	// whenever a drain finishes ($uploading flips back to false) plus
	// once on mount. lastUploadedSeq is the highest enqueue seq that
	// replayed successfully; gapDetected flags a hole in the upload
	// order (a later mutation succeeded while an earlier one failed).
	let checkpoint = $state({ lastUploadedSeq: 0, gapDetected: false })
	$effect(() => {
		if (!$uploading) checkpoint = offlineCheckpoint()
	})

	let draft = $state('')
	let lastError = $state('')

	// Posts this tab has handed to the queue and not yet seen land. The
	// queue's own consumer surface is a COUNT (pendingMutations), so the
	// words themselves exist nowhere the visitor can see them - during the
	// demo's hero flow the guestbook looks like it swallowed the post and
	// the durability claim has to be taken on arithmetic alone. These are
	// this tab's memory only: a reload while offline keeps the mutations
	// (they are in IndexedDB) but not their text, because nothing in the
	// client API can enumerate a persisted queue's payloads.
	let queued = $state(/** @type {Array<{ token: string, text: string, at: number }>} */ ([]))

	function handlePost() {
		const text = draft.trim()
		if (!text) return
		draft = ''
		lastError = ''
		const token = crypto.randomUUID()
		const at = Date.now()
		queued = [{ token, text, at }, ...queued]
		// Deliberately NOT awaited: while offline the promise settles only
		// when the queued call replays after reconnect (minutes, maybe).
		// Blocking the composer on that would defeat the demo. Failures
		// (validation, replay errors with live promise holders) surface
		// inline through the catch. Settling either way retires the local
		// echo - the server has answered, so the real row is authoritative.
		addEntry(text, at)
			.catch((err) => {
				lastError = `${err?.code ?? 'ERROR'}: ${err?.message ?? err}`
			})
			.finally(() => {
				queued = queued.filter((q) => q.token !== token)
			})
	}

	function timeOf(ts) {
		return new Date(ts).toLocaleTimeString()
	}

	let simulatedOffline = $state(false)

	// Combine the real socket state with the simulation. The mapping lives
	// in $lib/offline-connection with unit
	// coverage, because its load-bearing case - the 'connecting' window on
	// every page load being neither up nor down - is a startup state that no
	// browser test against a warm server can reach.
	const connection = $derived(connectionState($status, simulatedOffline))

	function goOffline() {
		if (!browser) return
		simulatedOffline = true
		client.simulateOffline()
	}

	function goOnline() {
		if (!browser) return
		simulatedOffline = false
		client.resumeOnline()
	}

	function toggleOffline() {
		if (simulatedOffline) goOnline()
		else goOffline()
	}

	$effect(() => () => {
		if (simulatedOffline) client.resumeOnline()
	})
</script>

<div class="max-w-3xl mx-auto p-8 space-y-4">
	<header>

		<h1 class="page-title mt-2">Offline queue: post now, sync later</h1>
		<p class="text-sm text-muted mt-1">
			A guestbook whose posts survive losing the network. With
			<code>offline: &#123; queue: true, persist: true &#125;</code>,
			an entry posted while disconnected queues in IndexedDB, survives
			a full tab reload, and replays exactly once on reconnect - the
			queue synthesizes an idempotency key per mutation and the
			server's <code>live.idempotent</code> wrapper dedups the replay.
		</p>
		<p class="text-sm text-muted mt-2">
			Try it right here: hit <strong>Go offline</strong>, sign the
			guestbook a few times (each post queues instead of sending), then
			<strong>Reconnect</strong> and watch the queue replay every entry
			exactly once. No DevTools needed.
		</p>
		<p class="text-xs text-muted mt-1 min-h-5" data-testid="off-author">
			{#if visitor.confirmed && me}
				Posting as
				<span class="inline-block w-2 h-2 rounded-full align-middle" style:background={me.color}></span>
				<strong>{me.name}</strong>
				<span class="font-mono">({me.id.slice(0, 8)})</span>
			{:else}
				{isOffline(connection) ? 'Identity pending reconnect' : 'Confirming identity...'}
			{/if}
		</p>
	</header>

	<!-- Queue status strip -->
	<section class="card bg-base-200" data-testid="off-status-strip">
		<div class="card-body py-3">
			<div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
				<span>
					<span class="font-bold tabular-nums" data-testid="off-pending-count">{$pendingMutations}</span>
					queued {$pendingMutations === 1 ? 'edit' : 'edits'}
				</span>
				{#if $uploading}
					<span class="flex items-center gap-1 text-info" data-testid="off-uploading">
						<span class="loading loading-spinner loading-xs"></span>
						replaying...
					</span>
				{/if}
				<span class="text-muted">
					checkpoint: seq
					<span class="font-mono" data-testid="off-checkpoint-seq">{checkpoint.lastUploadedSeq}</span>
					<span data-testid="off-checkpoint-gloss">(last post the queue uploaded)</span>
				</span>
				{#if checkpoint.gapDetected}
					<span class="badge badge-warning badge-sm" data-testid="off-gap-badge">upload gap detected</span>
				{/if}
			</div>
		</div>
	</section>

	<!-- Simulate offline / reconnect in-page, so the queue -> replay story is
	     visible without opening DevTools. -->
	<section
		class="card border {isOffline(connection) ? 'bg-warning/10 border-warning' : 'bg-base-200 border-transparent'}"
		data-testid="off-sim-card"
	>
		<div class="card-body py-3 gap-3">
			<div class="flex items-center justify-between gap-2">
				{#if connection === 'simulated'}
					<span class="badge badge-warning badge-sm" data-testid="off-sim-badge">simulated offline</span>
				{:else if connection === 'online'}
					<span class="badge badge-success badge-sm">online</span>
				{:else if connection === 'connecting'}
					<span class="badge badge-ghost badge-sm" data-testid="off-connecting-badge">connecting</span>
				{:else}
					<span class="badge badge-warning badge-sm" data-testid="off-down-badge">offline</span>
				{/if}
				<button
					type="button"
					class="btn pointer-coarse:min-h-11 pointer-coarse:min-w-11 {simulatedOffline ? 'btn-warning' : 'btn-outline'}"
					onclick={toggleOffline}
					data-testid="off-sim-toggle"
				>
					{simulatedOffline ? 'Reconnect' : 'Go offline'}
				</button>
			</div>
			<form onsubmit={(e) => { e.preventDefault(); handlePost() }} class="flex gap-2">
				<input
					class="input input-bordered min-w-0 flex-1 bg-base-200"
					bind:value={draft}
					maxlength="200"
					aria-label="Sign the guestbook"
					placeholder="Sign the guestbook..."
					data-testid="off-input"
				/>
				<button type="submit" class="btn btn-primary pointer-coarse:min-h-11 pointer-coarse:min-w-11" disabled={!draft.trim()} data-testid="off-post-button">Post</button>
			</form>
			<p class="text-xs text-muted" data-testid="off-composer-note">
				{#if connection === 'simulated'}
					Posts queue in this tab. Choose Reconnect to send them.
				{:else if connection === 'online'}
					Connected. Go offline to watch posts queue. The queue replays exactly once on reconnect.
				{:else if connection === 'connecting'}
					Opening the connection...
				{:else}
					Posts queue locally until the connection returns.
				{/if}
			</p>
			{#if lastError}
				<p class="text-xs text-error" data-testid="off-error">{lastError}</p>
			{/if}
		</div>
	</section>

	<!-- Entries -->
	<section class="card bg-base-100 border border-base-300 min-h-[16rem]">
		<div class="card-body py-3 space-y-2">
			<h2 class="section-title card-title">
				Entries <span class="font-normal">(<span data-testid="off-entries-count">{entries.length}</span> posted{#if queued.length}, <span data-testid="off-queued-visible">{queued.length}</span> queued{/if})</span>
			</h2>
			<ul class="space-y-1 text-sm" data-testid="off-entries">
				<!-- Queued posts render as the visitor's own words, ghosted and
				     chipped, at the head of the newest-first list. `data-queued`
				     vs `data-entry` is load-bearing, not decoration: a test
				     asking "did this text land exactly once" must not be able to
				     satisfy itself with a local echo that has not landed at all. -->
				{#each queued as q (q.token)}
					<li class="flex items-baseline gap-2 text-muted" data-queued data-testid="off-queued-row">
						<span class="text-muted text-xs font-mono w-20 shrink-0" data-composed-at={q.at}>{timeOf(q.at)}</span>
						<span class="badge badge-warning badge-xs shrink-0">queued</span>
						<span class="flex-1 break-words min-w-0">{q.text}</span>
					</li>
				{/each}
				{#each entries as entry (entry.id)}
					<li class="flex items-baseline gap-2" data-entry data-testid="off-entry-{entry.id}">
						<span class="text-muted text-xs font-mono w-20 shrink-0" data-received-at={entry.at} data-composed-at={entry.composedAt ?? entry.at}>{timeOf(entry.composedAt ?? entry.at)}</span>
						<span class="font-semibold shrink-0">{entry.by}</span>
						<span class="flex-1 break-words min-w-0">{entry.text}</span>
					</li>
				{/each}
				{#if entries.length === 0 && queued.length === 0}
					<li class="text-muted text-center py-6">No entries yet. Sign above - even offline.</li>
				{/if}
			</ul>
		</div>
	</section>

	<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2">
		<p>
			Client: <code>configure(&#123; offline: &#123; queue: true, persist: true,
			persistKey &#125; &#125;)</code> queues RPCs while disconnected and
			persists the queue to IndexedDB. The status strip renders the
			consumer stores: <code>pendingMutations</code> (live queued count),
			<code>uploading</code> (true while the reconnect drain replays), and
			<code>offlineCheckpoint()</code> (last uploaded seq + gap flag).
		</p>
		<p>
			Server: <code>addEntry</code> wraps in <code>live.idempotent</code>
			over the cluster-shared Redis store - the documented pairing for the
			durable queue, since every persisted mutation replays with an
			idempotency key. Entries live in a Redis list (LPUSH + LTRIM 50)
			behind a <code>live.stream</code> with <code>prepend: true</code>.
			Source:
			<a class="link" href="https://github.com/lanteanio/svelte-realtime-demo/blob/main/src/live/demos/offline.js" target="_blank" rel="noopener noreferrer">src/live/demos/offline.js</a>
		</p>
	</aside>
</div>
