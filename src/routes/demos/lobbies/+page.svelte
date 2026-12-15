<!--
	/demos/lobbies - rooms with enumeration, ownership, and share codes.

	Left: the live lobby browser (`lobby.rooms()`) - a table appears the
	moment its first subscriber arrives, the member count moves live, and
	each card carries the table's shortCodes() share code. Create a table
	by number, or join by pasting a code (decoded server-side; the secret
	never ships to the client).

	Right: the joined table - an ephemeral message feed, the presence
	row, and the owner role. The first joiner holds ownership with
	deterministic succession. "Clear table feed" is `ownerOnly`, so the server
	rejects any non-owner with FORBIDDEN regardless of what the UI shows.
-->
<script>
	import { lobby, resolveCode } from '$live/demos/lobbies'
	import { useVisitorIdentity } from '$lib/visitor-identity'

	const visitor = useVisitorIdentity()

	// --- Lobby browser: live view of the export's active rooms ---
	const browserView = lobby.rooms()
	$effect(() => () => browserView.destroy())

	const tables = $derived(
		[...browserView.rooms]
			.map(([key, r]) => ({ key, count: r.count, meta: r.meta }))
			.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
	)

	// --- Create / join ---
	let newId = $state('')
	let codeInput = $state('')
	let joinedId = $state(null)
	// Errors render where they happen: under the field, under the code
	// form, or inside the joined panel - never in one far-away slot.
	let fieldError = $state('')
	let codeError = $state('')
	let panelError = $state('')

	function randomId() {
		newId = String(Math.floor(Math.random() * 1_000_000))
	}

	function joinTable(id) {
		const clean = String(id ?? '').trim()
		if (!/^\d{1,9}$/.test(clean)) {
			fieldError = 'Table numbers are numeric (1-9 digits).'
			return
		}
		fieldError = ''
		openTable(String(Number(clean)))
	}

	function openTable(id) {
		if (id !== joinedId) {
			leaveTable()
			joinedId = id
		}
		scrollJoinedIntoView()
	}

	async function handleJoinByCode(e) {
		e?.preventDefault?.()
		const code = codeInput.trim()
		if (!code) return
		try {
			const id = await resolveCode(code)
			if (id === null) {
				codeError = 'That code does not decode.'
				return
			}
			codeError = ''
			openTable(id)
			codeInput = ''
		} catch (err) {
			codeError = err?.message ?? 'Code lookup failed'
		}
	}

	// At single-column widths the joined panel is the last card; bring it to
	// the visitor after a join instead of mutating below the fold.
	function scrollJoinedIntoView() {
		setTimeout(() => {
			document.querySelector('[data-testid="lob-table"]')?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' })
		}, 50)
	}

	// Share code: click to copy from inside the joined panel.
	let codeCopied = $state(false)
	async function copyShareCode(code) {
		try {
			await navigator.clipboard.writeText(code)
			codeCopied = true
			setTimeout(() => { codeCopied = false }, 1500)
		} catch { /* clipboard permission denied - the chip still shows the code */ }
	}

	function leaveTable() {
		joinedId = null
		messages = []
		presence = []
		owner = null
		streamError = null
		panelError = ''
	}

	// --- Joined table: data + presence + owner sub-streams ---
	let messages = $state([])
	let presence = $state([])
	let owner = $state(null)
	let streamError = $state(null)

	$effect(() => {
		if (!joinedId) return
		const dataStream = lobby.data(joinedId)
		const presStream = lobby.presence(joinedId)
		const ownerStream = lobby.owner(joinedId)
		const offData = dataStream.subscribe((v) => { messages = v ?? [] })
		const offError = dataStream.error.subscribe((v) => { streamError = v })
		const offPres = presStream.subscribe((v) => { presence = v ?? [] })
		const offOwner = ownerStream.subscribe((v) => { owner = v ?? null })
		return () => {
			offData()
			offError()
			offPres()
			offOwner()
		}
	})

	// The panel becomes usable after the room browser has the share code
	// and the socket is represented in the presence and ownership snapshots.
	const joinedMeta = $derived(tables.find((t) => t.key === joinedId)?.meta ?? null)
	const joinedCode = $derived(joinedMeta?.code ?? null)
	const joinedReady = $derived(visitor.confirmed && joinedMeta !== null && owner?.key != null &&
		presence.some((member) => member.key === visitor.current?.id))
	const isOwner = $derived(joinedReady && owner.key === visitor.current?.id)

	// --- Actions ---
	let draft = $state('')
	let sending = $state(false)

	async function handleSay(e) {
		e?.preventDefault?.()
		if (sending || !draft.trim() || !joinedId) return
		sending = true
		try {
			await lobby.say(joinedId, draft)
			draft = ''
			panelError = ''
		} catch (err) {
			panelError = err?.message ?? 'Send failed'
		} finally {
			sending = false
		}
	}

	async function clearTableFeed() {
		if (!joinedId) return
		try {
			await lobby.closeTable(joinedId)
			panelError = ''
		} catch (err) {
			// Non-owners are rejected server-side (FORBIDDEN) even if the
			// button were enabled - ownerOnly is the enforcement, not the UI.
			panelError = err?.code === 'FORBIDDEN' ? 'Only the table owner can clear the feed.' : (err?.message ?? 'Could not clear the feed.')
		}
	}

	// The friendly name for the owner, resolved against the same presence
	// roster the member chips use; the raw key prefix is only the fallback.
	const ownerName = $derived.by(() => {
		if (!owner?.key) return null
		const match = presence.find((p) => p.key === owner.key)
		return match?.data?.name ? { name: match.data.name, color: match.data.color } : null
	})

</script>

<div class="max-w-3xl mx-auto p-8 space-y-4">
	<header>
		<h1 class="page-title mt-2">Lobbies: browse, own, share</h1>
		<p class="text-sm text-muted mt-1">
			<code>live.room()</code> with <code>meta</code> +
			<code>enumerable</code> gives every export a live lobby browser
			(<code>lobby.rooms()</code>); <code>owner: true</code> tracks a host
			role with deterministic succession; <code>shortCodes()</code> mints
			the unguessable share code on each card. No registry table, no
			bookkeeping RPCs.
		</p>
	</header>

	<!-- @2xl, not @3xl: a 768px container rung engages at a 783px viewport, so
	     the old md: (768px viewport) intent was lost at exactly 768. -->
	<div class="grid gap-4 @2xl:grid-cols-2" data-testid="lobbies-columns">
		<div class="space-y-4">
			<div class="card bg-base-200">
				<div class="card-body py-3 space-y-3">
					<h2 class="section-title card-title">Open a table</h2>
					<form class="space-y-1" onsubmit={(e) => { e.preventDefault(); joinTable(newId) }}>
						<label for="lob-new-id" class="block text-xs font-medium">Table number</label>
						<div class="grid grid-cols-1 gap-2 @2xl:grid-cols-[minmax(8rem,1fr)_auto]">
							<!-- Compact on fine pointers, 44px where taps land. -->
							<input
								id="lob-new-id"
								class="input input-bordered input-sm w-full min-w-0 font-mono pointer-coarse:min-h-11"
								bind:value={newId}
								placeholder="Number"
								inputmode="numeric"
								pattern="[0-9]*"
								data-testid="lob-new-id"
							/>
							<div class="flex gap-2">
								<button type="button" class="btn btn-sm btn-outline flex-1 pointer-coarse:min-h-11" onclick={randomId} data-testid="lob-random">random</button>
								<!-- A fresh number opens (and owns) the table; an existing one joins it. -->
								<button type="submit" class="btn btn-sm btn-primary flex-1 pointer-coarse:min-h-11" data-testid="lob-create">Open / join</button>
							</div>
						</div>
						{#if fieldError}
							<p class="text-error text-xs" data-testid="lob-error">{fieldError}</p>
						{/if}
					</form>
					<form class="space-y-1" onsubmit={handleJoinByCode}>
						<label for="lob-code-input" class="block text-xs font-medium">Share code</label>
						<div class="grid grid-cols-1 gap-2 @2xl:grid-cols-[minmax(6rem,1fr)_auto]">
							<input
								id="lob-code-input"
								class="input input-bordered input-sm w-full min-w-0 font-mono pointer-coarse:min-h-11"
								bind:value={codeInput}
								placeholder="Code"
								maxlength="6"
								data-testid="lob-code-input"
							/>
							<button type="submit" class="btn btn-sm pointer-coarse:min-h-11 pointer-coarse:min-w-11" data-testid="lob-code-join">Join by code</button>
						</div>
						{#if codeError}
							<p class="text-error text-xs" data-testid="lob-code-error">{codeError}</p>
						{/if}
					</form>
				</div>
			</div>

			<div class="card bg-base-100 border border-base-300">
				<div class="card-body py-3 space-y-2">
					<h2 class="section-title card-title">Active tables</h2>
					<ul class="space-y-2" data-testid="lob-rooms">
						{#each tables as t (t.key)}
							<li
								class="flex items-center gap-2 text-sm"
								data-testid={`lob-room-${t.key}`}
							>
								<span class="font-semibold">{t.meta?.name ?? `Table ${t.key}`}</span>
								{#if t.meta?.code}
									<span class="badge badge-sm badge-outline font-mono" data-testid="lob-room-code">{t.meta.code}</span>
								{/if}
								<span class="text-muted text-xs ml-auto" data-testid="lob-room-count">{t.count}/{t.meta?.cap ?? '-'}</span>
								<button
									class="btn btn-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11"
									onclick={() => openTable(t.key)}
									disabled={joinedId === t.key}
									data-testid={`lob-room-join-${t.key}`}
								>
									{joinedId === t.key ? 'joined' : 'join'}
								</button>
							</li>
						{:else}
							{#if joinedId && !streamError}
								<li class="text-muted text-xs py-2">Opening Table {joinedId}...</li>
							{:else}
								<li class="text-muted text-xs py-2">
									No active tables. A table exists while someone is in it -
									open one above.
								</li>
							{/if}
						{/each}
					</ul>
				</div>
			</div>
		</div>

		<div class="card bg-base-100 border border-base-300 min-h-[16rem]" data-testid="lob-table">
			<div class="card-body py-3 space-y-2">
				{#if joinedId}
					<div class="flex items-center gap-2 flex-wrap">
						<h2 class="section-title card-title" data-testid="lob-table-title">Table {joinedId}</h2>
						{#if isOwner}
							<span class="badge badge-sm badge-primary" data-testid="lob-owner-badge">you own this table</span>
						{:else if joinedReady && ownerName}
							<span class="badge badge-sm badge-ghost gap-1" data-testid="lob-owner-badge">
								<span class="inline-block w-2 h-2 rounded-full" style:background={ownerName.color ?? '#888'}></span>
								owned by {ownerName.name}
							</span>
						{:else if joinedReady && owner?.key}
							<span class="badge badge-sm badge-ghost" data-testid="lob-owner-badge">owned by {owner.key.slice(0, 8)}</span>
						{/if}
						{#if joinedCode}
							<!-- The share code lives where sharing happens; click copies it. -->
							<button class="badge badge-sm badge-outline font-mono cursor-pointer pointer-coarse:min-h-11" onclick={() => copyShareCode(joinedCode)} title="Copy share code" data-testid="lob-share-code">
								{codeCopied ? 'copied' : joinedCode}
							</button>
						{/if}
						<button class="btn btn-xs btn-ghost ml-auto pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={leaveTable} data-testid="lob-leave">leave</button>
					</div>

					{#if streamError}
						<div class="alert alert-warning text-xs py-2">
							{streamError.code ?? 'ERROR'}: {streamError.message ?? ''}
						</div>
					{:else if !joinedReady}
						<p class="text-sm text-muted" role="status" data-testid="lob-joining">Joining table...</p>
					{:else}
					<ul class="flex flex-wrap gap-1 text-xs" data-testid="lob-presence">
						{#each presence as user (user.key)}
							<li class="badge badge-sm gap-1" style="background-color: {user.data?.color ?? '#888'}; color: white;">
								{user.data?.name ?? 'anon'}
							</li>
						{/each}
					</ul>

					<ul class="space-y-1 text-sm flex-1" data-testid="lob-feed">
						{#each messages as msg (msg.id)}
							<li class="flex gap-2 items-baseline" data-testid="lob-msg">
								<span class="font-semibold" style="color: {msg.color}">{msg.by}</span>
								<span>{msg.text}</span>
							</li>
						{:else}
							<li class="text-muted text-xs py-2">
								No messages yet. The feed is ephemeral by design - a
								late joiner starts empty.
							</li>
						{/each}
					</ul>

					<form onsubmit={handleSay} class="flex gap-2">
						<input
							class="input input-bordered input-sm flex-1 pointer-coarse:min-h-11"
							bind:value={draft}
							maxlength="140"
							placeholder="Say something..."
							aria-label="Message"
							disabled={sending}
							data-testid="lob-composer-input"
						/>
						<button type="submit" class="btn btn-sm btn-primary pointer-coarse:min-h-11 pointer-coarse:min-w-11" disabled={sending || !draft.trim()} data-testid="lob-send">Send</button>
					</form>

					{#if panelError}
						<p class="text-error text-xs" data-testid="lob-panel-error">{panelError}</p>
					{/if}
					<button
						class="btn btn-sm btn-error btn-outline pointer-coarse:min-h-11"
						onclick={clearTableFeed}
						disabled={!isOwner}
						data-testid="lob-close"
					>
						Clear table feed (owner only)
					</button>
					{#if !isOwner}
						<p class="text-xs text-muted">
							The server enforces <code>ownerOnly</code>. If a non-owner tries to
							clear the feed, the server returns <code>FORBIDDEN</code>.
						</p>
					{/if}
					{/if}
				{:else}
					<p class="text-muted text-sm my-auto text-center">
						Join a table to see its feed, presence, and owner role.
					</p>
				{/if}
			</div>
		</div>
	</div>

	<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2">
		<p>
			Server: <code>lobby = live.room()</code> on
			<code>demos:lobbies:&#123;id&#125;</code> with
			<code>meta</code> (name, code, cap - resolved once when the table
			opens), <code>enumerable: true</code>, <code>owner: true</code>,
			<code>ownerOnly: ['closeTable']</code>, and presence. The browser is
			<code>lobby.rooms()</code> - a snapshot, then live deltas as tables
			open, fill, and close.
		</p>
		<p>
			Codes come from <code>shortCodes(&#123; secret &#125;)</code>: a keyed
			Feistel bijection, so adjacent table numbers map to unrelated codes
			and <code>decode</code> recovers the id server-side (the
			<code>resolveCode</code> RPC) with no lookup table. A code is a share
			handle, not authorization - access stays open, and the room guard only
			checks the table number format.
			Ownership succession is deterministic: first joiner claims, the
			longest-joined member inherits on departure.
			See <a class="link" href="https://github.com/lanteanio/svelte-realtime-demo/blob/main/src/live/demos/lobbies.js" target="_blank" rel="noopener noreferrer">lobbies.js</a>.
		</p>
	</aside>
</div>
