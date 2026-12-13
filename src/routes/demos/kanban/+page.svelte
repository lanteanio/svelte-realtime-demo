<!--
	/demos/kanban - one shared CRDT board via live.doc map/array facets.

	Three things to film here:

	1. Open two tabs. Add a card in one; it appears in the other with
	   no RPC, no publish call, no optimistic bookkeeping. The write
	   applied to the local replica and merged across.

	2. In tab A move a card right while tab B moves a DIFFERENT card
	   in the same column. Both moves survive - every array element
	   carries its own CRDT identity, so concurrent inserts and
	   deletes never shift each other's targets.

	3. DevTools-offline one tab, shuffle some cards, reconnect. The
	   local replica IS the offline queue: one state-vector exchange
	   uploads exactly what the server lacks and downloads exactly
	   what the tab missed. No replay list, no conflict dialog.

	Mechanism: `kanban.doc(generation)` acquires the shared replica (reference
	counted - destroy() per component is safe). Named containers over
	one document: a 'cards' map (id -> {title, color}) and one order
	array per column. Reads are rune-backed and granular, so a title
	edit re-renders only that card. Multi-container edits (a move, a
	delete) wrap in doc.transact() = one atomic wire update.
-->
<script>
	import { documentSession } from '$lib/document-session.svelte'
	import { useVisitorIdentity } from '$lib/visitor-identity'
	import { tick, untrack } from 'svelte'
	import { SvelteSet } from 'svelte/reactivity'
	import { kanban } from '$live/demos/kanban'
	import { cardIdsByColumn, isCardRecord, removeCardId } from '$lib/kanban-order'
	import { confirmDestructive } from '$lib/confirm-destructive'

	const visitor = useVisitorIdentity()
	const me = $derived(visitor.current)

	const { data } = $props()
	const session = documentSession('kanban', untrack(() => data.generation), id => kanban.doc(id), () => {
		for (const timer of undoTimers.values()) clearTimeout(timer)
		undoTimers.clear()
		pendingUndos = []
		editingCardId = null
		lastError = ''
	})
	const board = $derived(session.current)
	const cards = $derived(board.map('cards'))
	const orders = $derived({
		todo: board.array('order-todo'),
		doing: board.array('order-doing'),
		done: board.array('order-done')
	})
	$effect(() => () => {
		// Pending undo timers outlive the component otherwise, and their
		// callback writes to state this page no longer owns.
		for (const timer of undoTimers.values()) clearTimeout(timer)
		undoTimers.clear()
	})

	// Card records come from every peer's replica, and the server merges
	// opaque CRDT bytes it cannot inspect, so a modified client can store
	// any string as a color. Svelte writes a style directive on first mount
	// by concatenating cssText without escaping: a ';' in the value would
	// end the declaration and append the writer's own CSS for every visitor.
	// Only a plain six-digit hex color reaches the style sink.
	const CARD_COLOR_RE = /^#[0-9a-fA-F]{6}$/
	const FALLBACK_CARD_COLOR = '#888888'
	function cardColor(card) {
		const color = card?.color
		return typeof color === 'string' && CARD_COLOR_RE.test(color) ? color : FALLBACK_CARD_COLOR
	}

	const COLUMN_IDS = ['todo', 'doing', 'done']
	const COLUMN_LABELS = { todo: 'Todo', doing: 'Doing', done: 'Done' }

	// Order changes rebuild membership. Each record has a separate validity
	// signal so replacing a title leaves its column and count intact.
	const ordered = $derived.by(() =>
		cardIdsByColumn(COLUMN_IDS.map(id => orders[id].toArray())).map(ids => ids.map(id => {
			const valid = $derived(isCardRecord(cards.get(id)))
			return { id, get valid() { return valid } }
		}))
	)
	const columns = $derived(COLUMN_IDS.map((id, i) => ({
		id, label: COLUMN_LABELS[id], cardIds: ordered[i].filter(card => card.valid).map(card => card.id)
	})))

	let drafts = $state({ todo: '', doing: '', done: '' })
	let lastError = $state('')
	let previousRefusal = $state.raw(null)
	const editFeedback = $derived(lastError || (board.lastRefusal !== previousRefusal && board.lastRefusal?.message))

	// Document mutators throw synchronously on a read-only mount (the
	// local view must never fork with edits the server would reject).
	// The guard grants everyone write, so this path only fires if that
	// changes; render it inline instead of letting it escape.
	function tryEdit(fn) {
		session.markEdited()
		previousRefusal = board.lastRefusal
		lastError = ''
		try { fn() } catch (err) { lastError = err?.message ?? String(err) }
	}

	function addCard(colId) {
		const title = drafts[colId].trim().slice(0, 120)
		if (!title) return
		const id = crypto.randomUUID()
		markLocal(id)
		tryEdit(() => {
			// Card body and column membership land as one wire update, so
			// a peer never sees an id whose card record is missing.
			board.transact(() => {
				cards.set(id, { title, color: me?.color ?? '#888888' })
				orders[colId].push(id)
			})
			drafts[colId] = ''
		})
	}

	function moveCard(fromCol, id, dir) {
		const toCol = COLUMN_IDS[COLUMN_IDS.indexOf(fromCol) + dir]
		if (!toCol || !orders[fromCol].toArray().includes(id) || !isCardRecord(cards.get(id))) return
		markLocal(id)
		tryEdit(() => {
			// Atomic move: delete + insert in one transaction. Without the
			// transact a peer could briefly render the card in both columns
			// (or neither) between the two updates.
			board.transact(() => {
				for (const order of Object.values(orders)) removeCardId(order, id)
				orders[toCol].push(id)
			})
		})
	}

	// A delete lands on every visitor's board at once, so it gets both halves
	// of Nielsen's pair: the confirm prevents the stray tap, and this window
	// repairs the deliberate one. The snapshot carries the card body, its
	// column and its index, which is what lets a restore land back where the
	// card was instead of at the end of some column.
	const UNDO_WINDOW_MS = 8000
	let pendingUndos = $state([])
	const undoTimers = new Map()
	let syncedBoard = $state.raw(null)
	let syncedRefusal = $state.raw(null)
	// A byte-rate refusal replaces the handle. Size refusals reload the
	// replica inside the same handle. Neither empty interim map is evidence
	// that a delete took effect.
	const reloading = $derived(board !== syncedBoard || board.lastRefusal !== syncedRefusal)
	const undoPaused = $derived(reloading || !!session.refusal)
	const visibleUndos = $derived(pendingUndos.filter(entry => !entry.restoring && !cards.has(entry.id)))

	function stopUndoTimer(token) {
		clearTimeout(undoTimers.get(token))
		undoTimers.delete(token)
	}

	function startUndoTimer(token) {
		stopUndoTimer(token)
		if (!undoPaused) undoTimers.set(token, setTimeout(() => forgetUndo(token), UNDO_WINDOW_MS))
	}

	// A cooldown can last longer than the entire undo window.
	$effect(() => {
		const paused = undoPaused
		untrack(() => {
			for (const { token, restoring } of pendingUndos) {
				if (paused || restoring) stopUndoTimer(token)
				else startUndoTimer(token)
			}
		})
	})

	$effect(() => {
		if (reloading && !board.synced) return
		const refreshed = reloading
		syncedBoard = board
		syncedRefusal = board.lastRefusal
		for (const entry of pendingUndos) {
			const present = cards.has(entry.id)
			if (refreshed && !present) {
				// The delete survived, but an optimistic restore did not.
				entry.restoring = false
			} else if (refreshed || present !== entry.restoring) {
				// A reloaded card needs no undo. Also retire the snapshot if
				// a peer restored it or deleted it again after our restore.
				forgetUndo(entry.token)
			}
		}
	})

	function forgetUndo(token) {
		stopUndoTimer(token)
		pendingUndos = pendingUndos.filter((entry) => entry.token !== token)
	}

	async function deleteCard(colId, id) {
		if (!await confirmDestructive('Delete this card from the shared board?', { undoable: true })) return
		// Read the body BEFORE the transaction; afterwards the map no longer
		// has it, and an undo with no record would restore an empty card.
		const record = cards.get(id)
		const index = orders[colId].toArray().indexOf(id)
		if (index < 0) return
		tryEdit(() => {
			board.transact(() => {
				for (const order of Object.values(orders)) removeCardId(order, id)
				cards.delete(id)
			})
			if (!isCardRecord(record)) return
			const token = crypto.randomUUID()
			pendingUndos = [...pendingUndos, { token, id, record, colId, index, restoring: false }]
			startUndoTimer(token)
		})
	}

	function undoDelete(token) {
		const entry = pendingUndos.find((item) => item.token === token)
		if (!entry || entry.restoring || undoPaused) return
		markLocal(entry.id)
		tryEdit(() => {
			const order = orders[entry.colId]
			// Peers keep editing during the undo window. Every element carries
			// its own CRDT identity, so the saved index is a position hint and
			// not a promise: clamp it to the column as it stands now, and never
			// add a second copy if the id is somehow already back.
			if (cards.get(entry.id) !== undefined) return
			board.transact(() => {
				for (const list of Object.values(orders)) removeCardId(list, entry.id)
				cards.set(entry.id, entry.record)
				order.insert(Math.min(entry.index, order.length), entry.id)
			})
			// The deadline is for clicking Undo. Even the first upload can
			// happen much later when offline. Keep one hidden snapshot per
			// restored card until the replica reloads or the card goes away.
			entry.restoring = true
			stopUndoTimer(token)
		})
	}

	// Replace-on-write: values are plain JSON, so a rename writes the
	// whole {title, color} record back under the same key.
	function renameCard(id, title) {
		markLocal(id)
		tryEdit(() => {
			const record = cards.get(id)
			if (isCardRecord(record)) cards.set(id, { ...record, title })
		})
	}

	// Renames commit on blur/Enter; while focused the input shows a local
	// draft, so a concurrent remote rename (map values are replace-on-write,
	// last-writer-wins) cannot clobber the caret mid-typing.
	let editingCardId = $state(null)
	let editingTitle = $state('')
	function beginRename(id) {
		editingCardId = id
		const record = cards.get(id)
		editingTitle = isCardRecord(record) ? record.title : ''
	}
	function commitRename(id) {
		if (editingCardId !== id || (!board.synced && session.refusal)) return
		const title = editingTitle.trim().slice(0, 120)
		editingCardId = null
		if (title && title !== cards.get(id)?.title) renameCard(id, title)
	}
	function focusRename(input) { input.focus() }

	async function renameKey(event, id) {
		if (event.key !== 'Enter' && event.key !== 'Escape') return
		event.preventDefault()
		if (event.key === 'Enter') commitRename(id)
		else editingCardId = null
		await tick()
		document.getElementById(`kb-title-${id}`)?.focus()
	}

	const remoteRing = new SvelteSet()
	const ringTimers = new Map()
	const localTouch = new Map()

	function markLocal(id) {
		clearTimeout(localTouch.get(id))
		localTouch.set(id, setTimeout(() => localTouch.delete(id), 1000))
	}

	function highlight(id) {
		if (localTouch.has(id)) return
		remoteRing.add(id)
		clearTimeout(ringTimers.get(id))
		ringTimers.set(id, setTimeout(() => {
			remoteRing.delete(id)
			ringTimers.delete(id)
		}, 1200))
	}

	// Track titles on the individual mounted row. Moving a row mounts a
	// new node, so compare column membership separately when orders change.
	function watchTitle(id) {
		return () => {
			let previous = untrack(() => cards.get(id)?.title)
			$effect(() => {
				const title = cards.get(id)?.title
				if (title !== previous) untrack(() => highlight(id))
				previous = title
			})
		}
	}

	let previousColumns = new Map()
	$effect(() => {
		const next = new Map()
		for (const col of columns) {
			for (const id of col.cardIds) {
				const previous = previousColumns.get(id)
				if (previous && previous !== col.id) untrack(() => highlight(id))
				next.set(id, col.id)
			}
		}
		previousColumns = next
	})

	$effect(() => () => {
		for (const timer of localTouch.values()) clearTimeout(timer)
		for (const timer of ringTimers.values()) clearTimeout(timer)
		localTouch.clear()
		ringTimers.clear()
	})

	function seedSampleCards() {
		const samples = [
			{ col: 'todo', title: 'Open this page in a second tab' },
			{ col: 'doing', title: 'Move a card in each tab at once' },
			{ col: 'done', title: 'Watch both edits survive the merge' }
		]
		tryEdit(() => {
			board.transact(() => {
				for (const s of samples) {
					const id = crypto.randomUUID()
					markLocal(id)
					cards.set(id, { title: s.title, color: me?.color ?? '#888888' })
					orders[s.col].push(id)
				}
			})
		})
	}
</script>

<!-- The live region stays mounted and only its contents toggle: assistive tech
     binds a region when it enters the DOM and announces SUBSEQUENT mutations,
     so inserting the region and its text together announces unreliably. Same
     reasoning as /demos/pagination. pointer-events-none stops a lingering
     toast from swallowing clicks aimed at the board underneath it; the button
     takes its own events back. -->
<div class="toast toast-end z-50 pointer-events-none" role="status" aria-live="polite">
	{#each visibleUndos as undo (undo.token)}
		<div class="alert alert-warning py-2 px-3 text-sm shadow-lg gap-2" data-testid="kb-undo-toast">
			<span class="truncate max-w-[12rem]">"{undo.record.title}"</span>
			<button
				class="btn btn-xs pointer-events-auto pointer-coarse:min-h-11 pointer-coarse:min-w-11"
				disabled={undoPaused}
				onclick={() => undoDelete(undo.token)}
				data-testid="kb-undo-{undo.id}"
			>
				Undo delete
			</button>
		</div>
	{/each}
</div>

<div class="max-w-5xl mx-auto p-8 space-y-4">
	<header>

		<h1 class="page-title mt-2">Kanban: a shared CRDT document</h1>
		<p class="text-sm text-muted mt-1">
			One <code>live.doc</code>, zero RPC handlers. A
			<code>cards</code> map plus one order array per column; every
			edit applies to the local replica in the same tick and merges
			everywhere. Cards move between columns with their arrow buttons.
			Concurrent moves from two tabs both survive
			(per-element CRDT identity). The local replica IS the offline queue.
			On reconnect, offline edits and sync history share one 8 KiB update.
			The board resets daily at 02:00 UTC, at 448 KiB of stored state or
			at 7 KiB of sync history. A reset discards unsynced edits.
		</p>
		{#if visitor.confirmed && me}
			<p class="text-xs text-muted mt-1">
				Editing as
				<span class="inline-block w-2 h-2 rounded-full align-middle" style:background={me.color}></span>
				<strong>{me.name}</strong>
				<span class="font-mono">({me.id.slice(0, 8)})</span>
				- cards carry their creator's color; a ring marks a peer's fresh edit
			</p>
		{/if}
	</header>

	{#if session.notice}
		<p role="status" class="alert" data-testid="document-reset">{session.notice}</p>
	{/if}
	{#if session.refusal}
		<p role="alert" class="alert alert-warning" data-testid="document-refusal">{session.refusal}</p>
	{/if}

	<div class="flex items-center gap-2 text-xs">
		{#if board.synced}
			<span class="badge badge-success badge-sm" data-testid="kb-synced-badge" data-generation={session.generation}>synced</span>
		{:else}
			<span class="badge badge-ghost badge-sm" data-testid="kb-syncing-badge">syncing...</span>
		{/if}
		{#if board.degraded}
			<span class="badge badge-warning badge-sm" data-testid="kb-degraded-badge">degraded - retrying sync</span>
		{/if}
		{#if board.readOnly}
			<span class="badge badge-neutral badge-sm" data-testid="kb-readonly-badge">read-only</span>
		{/if}
		{#if editFeedback}
			<span role="status" class="text-error" data-testid="kb-error">{editFeedback}</span>
		{/if}
	</div>

	{#if board.synced && columns.every((c) => c.cardIds.length === 0)}
		<div class="alert py-2 text-sm flex flex-wrap items-center gap-2" data-testid="kb-seed">
			<span>The shared board is empty.</span>
			<button class="btn btn-sm btn-primary" onclick={seedSampleCards} data-testid="kb-seed-button">
				Add sample cards
			</button>
			<span>then open this page in a second tab and move cards in both.</span>
		</div>
	{/if}

	<div class="grid grid-cols-1 @2xl:grid-cols-3 gap-4">
		{#each columns as col (col.id)}
			<section class="card bg-base-100 border border-base-300" data-testid="kb-col-{col.id}">
				<div class="card-body p-3 space-y-2">
					<h2 class="section-title card-title justify-between">
						{col.label}
						<span class="badge badge-ghost badge-sm" data-testid="kb-count-{col.id}">{col.cardIds.length}</span>
					</h2>

					<ul class="space-y-2 min-h-[8rem]" data-testid="kb-cards-{col.id}">
						{#each col.cardIds as id (id)}
							{@const card = cards.get(id)}
							<li {@attach watchTitle(id)} class="card bg-base-200 transition-shadow {remoteRing.has(id) ? 'ring-2 ring-primary/60' : ''}" data-testid="kb-card-{id}">
								<div class="card-body p-2 gap-1">
									<div class="flex items-center gap-2">
										<span
											class="inline-block w-2 h-2 rounded-full shrink-0"
											style:background={cardColor(card)}
											data-testid="kb-color-{id}"
										></span>
										<!-- Per-card controls: compact on fine pointers, 44px where taps land. -->
										{#if editingCardId === id && !board.readOnly}
											<input
												class="input input-ghost input-xs flex-1 min-w-0 px-1 pointer-coarse:min-h-11"
												bind:value={editingTitle}
												use:focusRename
												onblur={() => commitRename(id)}
												onkeydown={(event) => renameKey(event, id)}
												aria-label="Card title"
												data-testid="kb-title-input-{id}"
											/>
										{:else if board.readOnly}
											<span class="min-w-0 break-words px-1 text-sm" data-testid="kb-title-{id}">{card?.title}</span>
										{:else}
											<button
												type="button"
												class="min-w-0 flex-1 break-words rounded px-1 text-left text-sm hover:underline pointer-coarse:min-h-11"
												id="kb-title-{id}"
												aria-label="Edit title: {card?.title}"
												onclick={() => beginRename(id)}
												data-testid="kb-title-{id}"
											>{card?.title}</button>
										{/if}
									</div>
									<!-- Arrows pair up on the left; delete sits apart on the right so the
									     highest-frequency taps never bracket the destructive one. Below the
									     two-column rung the columns stack vertically, so the glyphs turn
									     vertical too - the action is the same "previous/next column" either way. -->
									<div class="flex gap-1">
										<button
											class="btn btn-ghost btn-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11"
											onclick={() => moveCard(col.id, id, -1)}
											disabled={board.readOnly || col.id === COLUMN_IDS[0]}
											aria-label="Move to previous column"
											data-testid="kb-move-left-{id}"
										>
											<span class="@2xl:hidden">&uarr;</span><span class="hidden @2xl:inline">&larr;</span>
										</button>
										<button
											class="btn btn-ghost btn-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11"
											onclick={() => moveCard(col.id, id, 1)}
											disabled={board.readOnly || col.id === COLUMN_IDS[COLUMN_IDS.length - 1]}
											aria-label="Move to next column"
											data-testid="kb-move-right-{id}"
										>
											<span class="@2xl:hidden">&darr;</span><span class="hidden @2xl:inline">&rarr;</span>
										</button>
										<button
											class="btn btn-ghost btn-xs ml-auto text-error/60 hover:text-error pointer-coarse:min-h-11 pointer-coarse:min-w-11"
											onclick={() => deleteCard(col.id, id)}
											disabled={board.readOnly}
											aria-label="Delete card"
											data-testid="kb-delete-{id}"
										>
											&#10005;
										</button>
									</div>
								</div>
							</li>
						{:else}
							<li class="text-muted text-xs text-center py-4">No cards - add one below.</li>
						{/each}
					</ul>

					<form
						onsubmit={(e) => { e.preventDefault(); addCard(col.id) }}
						class="flex gap-1"
					>
						<input
							class="input input-bordered input-sm flex-1 min-w-0 bg-base-200 pointer-coarse:min-h-11"
							bind:value={drafts[col.id]}
							disabled={board.readOnly}
							placeholder="Add a card..."
							aria-label="Add a card to {col.label}"
							data-testid="kb-add-input-{col.id}"
						/>
						<button
							type="submit"
							class="btn btn-primary btn-sm pointer-coarse:min-h-11 pointer-coarse:min-w-11"
							disabled={board.readOnly || !drafts[col.id].trim()}
							data-testid="kb-add-button-{col.id}"
						>
							Add
						</button>
					</form>
				</div>
			</section>
		{/each}
	</div>

	<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2">
		<p>
			The server declares <code>live.doc</code> with a topic for each
			board generation. The guard checks the generation and the server
			limits the size of each update. The coordinator on
			<code>platform.crdt</code> in <code>hooks.ws.js</code> shares accepted
			edits across replicas.
		</p>
		<p>
			On the client, <code>kanban.doc(generation)</code> returns the root handle.
			<code>board.map('cards')</code> and <code>board.array('order-*')</code>
			are named containers sharing one update stream. Mutations like
			<code>cards.set(id, &#123; ...cards.get(id), title &#125;)</code> apply
			synchronously; <code>board.transact(() =&gt; ...)</code> batches a
			move into one atomic wire update. <code>synced</code> /
			<code>degraded</code> / <code>readOnly</code> are live on the view.
			Source:
			<a class="link" href="https://github.com/lanteanio/svelte-realtime-demo/blob/main/src/live/demos/kanban.js" target="_blank" rel="noopener noreferrer">src/live/demos/kanban.js</a>
		</p>
	</aside>
</div>
