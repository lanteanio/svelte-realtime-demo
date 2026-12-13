<!--
	/demos/collab-editor - CRDT-anchored selections vs raw offsets.

	Two multiplayer rooms, ONE shared live.doc. Both textareas bind to
	the same doc.text('body') facet, so the text under both panels is
	always identical - the only difference is the selection layer:

	- The Offset panel publishes raw { start, end } offsets. They are
	  frozen numbers: an edit before a remote selection shifts the text
	  but not the stored offsets, so the published range slides onto
	  the wrong characters. The offset wire passes the object verbatim,
	  so the panel also ships the text the range covered at publish
	  time - that is what lets a drifted row say so.
	- The CRDT panel binds the room to the document (room.bindDoc) and
	  publishes { field, start, end }; the range travels as a position
	  anchor inside the CRDT and room.selections re-resolves it against
	  the current text on every edit, so the range stays glued. The
	  anchor wire carries no app fields - it does not need a drift cue,
	  staying glued IS its proof.

	Edits are applied as the minimal splice: the input handler diffs
	the previous document value against the new textarea value by
	common prefix/suffix. A native textarea input event is always a
	single-region edit (typing, deleting, or pasting over a selection),
	so one delete+insert pair reproduces it exactly - replacing the
	whole text on every keystroke would work too, but it would turn
	every keystroke into a full-document rewrite and defeat the point
	of character-level merging.
-->
<script>
	import { documentSession } from '$lib/document-session.svelte'
	import { untrack } from 'svelte'
	import ResetNotice from '$lib/components/ResetNotice.svelte'
	import { editorDoc, offsetRoom, crdtRoom } from '$live/demos/collab-editor'
	import { confirmDestructive } from '$lib/confirm-destructive'
	import { useVisitorIdentity } from '$lib/visitor-identity'

	const visitor = useVisitorIdentity()
	const me = $derived(visitor.confirmed ? visitor.current : null)

	// One shared replica: both panels read and write the same DocText.
	// The handle is reference-counted, so one acquire + one destroy.
	const { data } = $props()
	const session = documentSession('collab-editor', untrack(() => data.generation), id => editorDoc.doc(id), () => {
		// Presence outlives the document. Retire both selections even if
		// restoring the caret suppresses the next selection event.
		offsetView.setSelection(null)
		crdtView.setSelection(null)
		lastPublished.offset = undefined
		lastPublished.crdt = undefined
		localSelections = { offset: null, crdt: null }
		awaitingClear = null
		clearNotice = null
		hadText = false
		editError = ''
	})
	const doc = $derived(session.current)
	const body = $derived(doc.text('body'))

	$effect(() => {
		if (!me) return
		offsetRoom.identify(me.id)
		crdtRoom.identify(me.id)
	})

	const offsetView = offsetRoom.room()
	// bindDoc wires the crdt selection layer to the document the
	// selections index into; without it a crdt setSelection is dropped.
	const crdtView = crdtRoom.room()
	$effect(() => { crdtView.bindDoc(doc) })

	$effect(() => () => {
		offsetView.destroy()
		crdtView.destroy()
	})

	let editError = $state('')
	let previousRefusal = $state.raw(null)
	const editFeedback = $derived(editError || (doc.lastRefusal !== previousRefusal && doc.lastRefusal?.message))
	let localSelections = $state.raw({ offset: null, crdt: null })

	/**
	 * Common prefix/suffix diff between two document values. Exact for the
	 * single-region edits a native input event produces, and the same
	 * splice a remote edit arrives as - which is what lets the caret
	 * mapping below ride on it too.
	 * @param {string} prev @param {string} next
	 */
	function diffSplice(prev, next) {
		let start = 0
		const maxStart = Math.min(prev.length, next.length)
		while (start < maxStart && prev[start] === next[start]) start++
		let prevEnd = prev.length
		let nextEnd = next.length
		while (prevEnd > start && nextEnd > start && prev[prevEnd - 1] === next[nextEnd - 1]) {
			prevEnd--
			nextEnd--
		}
		return { start, prevEnd, nextEnd }
	}

	/**
	 * Apply a textarea edit to the document as the minimal splice. The
	 * local write applies synchronously, so the re-rendered value equals
	 * the DOM value and the caret stays put.
	 * @param {Event} e
	 */
	function applyEdit(e) {
		previousRefusal = doc.lastRefusal
		const el = /** @type {HTMLTextAreaElement} */ (e.currentTarget)
		const next = el.value
		const prev = body.value
		if (next === prev) return
		const { start, prevEnd, nextEnd } = diffSplice(prev, next)
		try {
			session.markEdited()
			doc.transact(() => {
				if (prevEnd > start) body.delete(start, prevEnd - start)
				if (nextEnd > start) body.insert(start, next.slice(start, nextEnd))
			})
			editError = ''
		} catch (err) {
			editError = err?.code ? `${err.code}: ${err.message ?? ''}` : (err?.message ?? String(err))
		}
	}

	// --- Caret preservation across remote edits ---
	// Assigning .value to a focused textarea throws the caret to the end -
	// mid-script, that feels like the editor fighting back. So the effect
	// below owns the textarea value outright (there is no template value
	// binding): it still sees the OLD DOM value and selection when a doc
	// change arrives, maps the selection through the incoming splice, and
	// writes value and caret in the same breath. A template binding would
	// write the value first and destroy the selection the mapping needs.
	// Local edits never diverge (the write is synchronous, so el.value
	// already equals the doc), which means only remote splices take the
	// mapping path.
	const textareaRefs = { offset: null, crdt: null }

	// selectionchange fires one coalesced event per task, including for
	// touch selection handles and for a tap that collapses a selection -
	// the per-element select/keyup/mouseup trio left phone visitors'
	// published ranges permanently stale in every other tab. The dedupe
	// key stops the same range from republishing on every keystroke.
	const lastPublished = { offset: undefined, crdt: undefined }

	function mapThroughSplice(pos, splice) {
		if (pos <= splice.start) return pos
		if (pos >= splice.prevEnd) return pos + (splice.nextEnd - splice.prevEnd)
		return splice.nextEnd
	}

	$effect(() => {
		const next = body.value
		for (const mode of ['offset', 'crdt']) {
			const el = textareaRefs[mode]
			if (!el || el.value === next) continue
			if (document.activeElement === el) {
				const splice = diffSplice(el.value, next)
				const start = mapThroughSplice(el.selectionStart ?? 0, splice)
				const end = mapThroughSplice(el.selectionEnd ?? 0, splice)
				el.value = next
				el.setSelectionRange(start, end)
				// The restore is local UX, not a new selection: swallow the
				// selectionchange it fires so the published range stays
				// frozen. Republishing the mapped offsets would quietly
				// un-drift the Offset panel exactly when its owner is
				// looking at it.
				lastPublished[mode] = start === end ? 'null' : `${start}:${end}`
			} else {
				el.value = next
			}
		}
	})

	/**
	 * Publish the local selection onto a room's roster. Offset mode sends
	 * the raw numbers plus the text they covered at publish time (extra
	 * fields ride the offset wire verbatim), so every panel can render
	 * selected-vs-now-covers and the drift declares itself; crdt mode
	 * names the text container so the range can anchor into the bound
	 * document. A collapsed caret clears the published selection so
	 * panels only show real ranges.
	 * @param {import('svelte-realtime/multiplayer').MultiplayerRoom} room
	 * @param {'offset' | 'crdt'} mode
	 * @param {HTMLTextAreaElement} el
	 */
	function publishSelection(room, mode, el) {
		const start = el.selectionStart ?? 0
		const end = el.selectionEnd ?? 0
		const key = start === end ? 'null' : `${start}:${end}`
		if (lastPublished[mode] === key) return
		lastPublished[mode] = key
		try {
			if (start === end) {
				room.setSelection(null)
				localSelections = { ...localSelections, [mode]: null }
			} else if (mode === 'crdt') {
				room.setSelection({ field: 'body', start, end })
				// Keep the ANCHOR, not the offsets. The numbers are only true of
				// the document as it stands at this instant; an edit in front of
				// the range moves the characters and leaves them behind. Every
				// other tab re-resolves this selection from its anchor on each
				// edit, so storing raw offsets here made the acting visitor the
				// one participant whose own row drifted.
				localSelections = { ...localSelections, crdt: { anchor: body.anchorRange(start, end) } }
			} else {
				const snippet = body.value.slice(start, end)
				room.setSelection({ start, end, snippet, generation: session.generation })
				localSelections = { ...localSelections, offset: { start, end, snippet } }
			}
		} catch (err) {
			editError = err?.message ?? String(err)
		}
	}

	function onSelectionChange() {
		for (const mode of ['offset', 'crdt']) {
			const el = textareaRefs[mode]
			if (el && document.activeElement === el) {
				publishSelection(mode === 'crdt' ? crdtView : offsetView, mode, el)
			}
		}
	}

	/**
	 * Resolve selections against the current document so anchored ranges stay
	 * on their text and fixed offsets can show the text they now cover.
	 * @param {import('svelte-realtime/multiplayer').MultiplayerRoom} room
	 * @param {'offset' | 'crdt'} mode
	 * @param {Map} peers
	 */
	function selectionRows(room, mode, peers) {
		const text = body.value
		const rows = []
		const local = localSelections[mode]
		if (local) {
			// The crdt row resolves from its anchor on every render, which is
			// exactly what the room does for every peer - so the acting visitor
			// sees their own selection behave the way the other tabs render it.
			// Before this it was the one row in the panel that drifted, which
			// made the proof contradict itself for the person most likely to be
			// watching. The offset row keeps its frozen numbers deliberately:
			// that drift is the thing that panel exists to show.
			const resolved = mode === 'crdt' && local.anchor instanceof Uint8Array
				? body.resolveRange(local.anchor)
				: local
			if (resolved) {
				const start = Math.max(0, Math.min(resolved.start, text.length))
				const end = Math.max(start, Math.min(resolved.end, text.length))
				if (end > start) {
					const covers = text.slice(start, end)
					rows.push({
						key: `local:${mode}`,
						name: me?.name ?? 'You',
						color: me?.color ?? '#888',
						start,
						end,
						snippet: covers,
						published: typeof local.snippet === 'string' ? local.snippet : undefined,
						local: true
					})
				}
			}
		}
		for (const [key, sel] of Object.entries(room.selections)) {
			if (!me || key === me.id) continue
			if (!sel || typeof sel.start !== 'number' || typeof sel.end !== 'number') continue
			if (sel.field && sel.field !== 'body') continue
			if (mode === 'offset' && sel.generation !== session.generation) continue
			// Offset mode can point past the end after deletions; clamp so
			// the drift renders as a wrong-but-visible bar, never a crash.
			const start = Math.max(0, Math.min(sel.start, text.length))
			const end = Math.max(start, Math.min(sel.end, text.length))
			const peer = peers.get(key)
			rows.push({
				key,
				name: peer?.data?.name ?? 'peer',
				color: peer?.color ?? '#888',
				start,
				end,
				snippet: text.slice(start, end),
				published: typeof sel.snippet === 'string' ? sel.snippet : undefined,
				local: false
			})
		}
		return rows
	}

	function indexPeers(room) {
		return new Map(me ? room.others.filter(p => p.key !== me.id).map(p => [p.key, p]) : [])
	}
	const offsetPeers = $derived(indexPeers(offsetView))
	const crdtPeers = $derived(indexPeers(crdtView))
	const offsetRows = $derived(selectionRows(offsetView, 'offset', offsetPeers))
	const crdtRows = $derived(selectionRows(crdtView, 'crdt', crdtPeers))

	// A room reaction can arrive before the document, or even when the
	// document rejected the edit. Only a peer observing the matching text
	// deletion can credit it. Keep the visitor's identity out of the snapshot.
	const actions = $derived(doc.map('actions'))
	let localClear
	let previousClear
	let hadText = false
	let awaitingClear = $state(null)
	let clearNotice = $state.raw(null)
	$effect(() => {
		const marker = actions.get('clear')
		const changed = marker !== previousClear
		const wasPopulated = hadText
		previousClear = marker
		hadText = doc.synced && body.value.length > 0
		if (!doc.synced || !wasPopulated || hadText || !changed || typeof marker !== 'string' || marker === localClear) return
		awaitingClear = marker
	})
	// Once the deletion arrived, later typing changes neither its author
	// nor the reading interval that starts when the room event arrives.
	$effect(() => {
		if (!awaitingClear) return
		const timer = setTimeout(() => { awaitingClear = null }, 15_000)
		return () => clearTimeout(timer)
	})
	$effect(() => {
		const reactions = offsetView.reactions
		if (!awaitingClear) return
		const reaction = reactions.find(event => event.token === awaitingClear)
		if (!reaction) return
		const actor = reaction.key === me?.id ? me : offsetPeers.get(reaction.key)?.data
		if (!actor) return
		clearNotice = { name: actor.name }
		awaitingClear = null
	})

	async function clearDocument() {
		const generation = session.generation
		if (!await confirmDestructive('Clear the shared collaborative document?')) return
		if (generation !== session.generation) return
		previousRefusal = doc.lastRefusal
		try {
			if (body.length > 0) {
				session.markEdited()
				localClear = crypto.randomUUID()
				doc.transact(() => {
					body.delete(0, body.length)
					actions.set('clear', localClear)
				})
				offsetView.react(localClear)
			}
			localSelections = { offset: null, crdt: null }
			editError = ''
		} catch (err) {
			editError = err?.message ?? String(err)
		}
	}

	const docLength = $derived(body.value.length)
	const pct = (n) => (100 * n) / Math.max(1, docLength)
	const clip = (s) => (s.length > 40 ? `${s.slice(0, 40)}...` : s)
</script>

<svelte:document onselectionchange={onSelectionChange} />

<div class="max-w-6xl mx-auto p-8 space-y-4">
	<header>
		<h1 class="page-title mt-2">Collab editor: selections that survive edits</h1>
		<p class="text-sm text-muted mt-1" data-testid="intro">
			Both panels edit the <em>same</em> <code>live.doc</code> text; only the
			selection layer differs. The <strong>Offset</strong> panel declares
			<code>selections: 'offset'</code>: raw <code>&#123; start, end &#125;</code>
			numbers stamped on the presence roster. The <strong>CRDT</strong> panel
			declares <code>selections: 'crdt'</code> and binds the room to the
			document via <code>room.bindDoc(doc)</code>, so a published range
			travels as a position anchor inside the CRDT. The selection rows under
			each panel are the proof: after an edit lands in front of a published
			range, the Offset panel's rows slide onto the wrong characters and say
			so, while the CRDT panel's rows stay glued to the original text. (Each
			panel is its own room, so a selection only shows up in the matching
			panel of the other tab.) On reconnect, offline edits and sync history
			share one 8 KiB update. The document resets daily at 02:00 UTC,
			at 448 KiB of stored state or at 7 KiB of sync history.
			A reset discards unsynced edits.
		</p>
		{#if me}
			<p class="text-xs text-muted mt-1">
				Editing as
				<span class="inline-block w-2 h-2 rounded-full align-middle" style:background={me.color}></span>
				<strong>{me.name}</strong>
			</p>
		{/if}
		<ResetNotice notice={clearNotice} action="Document cleared" />
	</header>

	{#if session.notice}
		<p role="status" class="alert" data-testid="document-reset">{session.notice}</p>
	{/if}
	{#if session.refusal}
		<p role="alert" class="alert alert-warning" data-testid="document-refusal">{session.refusal}</p>
	{/if}

	<ol class="text-sm text-muted list-decimal list-inside space-y-0.5" data-testid="collab-steps">
		<li>Open this page in a second tab.</li>
		<li>Here, select a word in <em>both</em> textareas - each panel publishes its own range.</li>
		<li>
			In the other tab, type in front of that word: the Offset row drifts and flags the
			mismatch, the CRDT row stays glued.
		</li>
	</ol>

	<div class="flex items-center gap-3 text-xs text-muted">
		<span data-testid="collab-doc-length">{docLength} chars</span>
		<span data-testid="collab-doc-synced">{doc.synced ? 'synced' : 'syncing...'}</span>
		<button
			class="btn btn-outline btn-error btn-sm pointer-coarse:min-h-11 pointer-coarse:min-w-11"
			onclick={clearDocument}
			data-testid="collab-clear"
		>
			Clear document
		</button>
		{#if editFeedback}
			<span role="status" class="text-error" data-testid="collab-error">{editFeedback}</span>
		{/if}
	</div>

	{#snippet panel(mode, title, room, testPrefix, rows, peers)}
		<section class="card bg-base-200" data-testid="{testPrefix}-panel">
			<div class="card-body py-3 space-y-2">
				<h2 class="section-title card-title">
					{title}
					<span class="badge badge-ghost badge-xs font-mono">selections: '{mode}'</span>
				</h2>
				<textarea
					class="textarea textarea-bordered w-full h-40 font-mono text-sm leading-relaxed"
					spellcheck="false"
					maxlength="4000"
					placeholder="Type here - the other panel (and every other tab) sees the same text."
					aria-label="Shared document, {mode} selections"
					oninput={applyEdit}
					bind:this={textareaRefs[mode]}
					data-testid="{testPrefix}-textarea"
				></textarea>
				<div class="text-xs text-muted">
					{peers.size}
					{peers.size === 1 ? 'other person' : 'others'} in this room
				</div>
				<div class="space-y-2" data-testid="{testPrefix}-selections">
					{#each rows as row (row.key)}
						<div
							class="text-xs space-y-1 rounded px-2 py-1 {row.local ? 'border border-primary/40 bg-primary/10' : ''}"
							data-testid="{testPrefix}-selection-row"
							data-local={row.local ? 'true' : 'false'}
						>
							<div class="flex items-baseline gap-2 flex-wrap">
								<span class="font-semibold" style:color={row.color}>{row.name}</span>
								{#if row.local}<span class="badge badge-primary badge-xs">you</span>{/if}
								<span class="font-mono text-muted">[{row.start}, {row.end})</span>
								{#if row.published !== undefined && row.published !== row.snippet}
									<span class="truncate text-muted">selected "{clip(row.published)}"</span>
									<span class="text-warning font-medium" data-testid="{testPrefix}-selection-drift">
										now covers "{clip(row.snippet)}"
									</span>
								{:else}
									<span class="truncate text-muted">"{clip(row.snippet)}"</span>
								{/if}
							</div>
							<div class="relative h-2 rounded bg-base-300 overflow-hidden">
								<div
									class="absolute inset-y-0 rounded"
									style="left: {pct(row.start)}%; width: {Math.max(0.5, pct(row.end - row.start))}%; background: {row.color}"
								></div>
							</div>
						</div>
					{:else}
						<p class="text-sm text-muted" data-testid="{testPrefix}-selections-empty">
							Select text in the box above - or open a second tab and select there - and the
							range lands here as a row.
						</p>
					{/each}
				</div>
			</div>
		</section>
	{/snippet}

	<div class="grid grid-cols-1 @5xl:grid-cols-2 gap-4">
		{@render panel('offset', 'Offset selections (drift)', offsetView, 'collab-offset', offsetRows, offsetPeers)}
		{@render panel('crdt', 'CRDT selections (glued)', crdtView, 'collab-crdt', crdtRows, crdtPeers)}
	</div>

	<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2">
		<p>
			Server: one <code>live.doc</code> export both panels bind their
			textarea to (<code>doc.text('body')</code>, persisted as a
			compacted CRDT snapshot in Redis), plus two
			<code>live.multiplayer</code> exports that differ only in
			<code>selections: 'offset'</code> vs <code>selections: 'crdt'</code>.
			Selections are presence fields, so both rooms declare
			<code>presence</code>; ranges are published with
			<code>room.setSelection(...)</code> and read back from
			<code>room.selections</code>. The crdt room resolves each peer's
			anchor against the bound document reactively, so ranges
			re-resolve on every edit.
		</p>
		<p>
			Edits go through <code>doc.transact()</code> as a minimal
			delete+insert splice; local writes apply synchronously and merge
			everywhere without a server round trip deciding a winner. See
			<a class="link" href="https://github.com/lanteanio/svelte-realtime-demo/blob/main/src/live/demos/collab-editor.js" target="_blank" rel="noopener noreferrer">collab-editor.js</a>.
		</p>
	</aside>
</div>
