<!--
	Board page - the main collaborative canvas.

	This is where all the action happens. Users see a shared canvas with
	sticky notes they can create, drag, edit, delete, and rearrange.
	Other users' cursors appear in real time, and a presence bar shows
	who's currently on the board.

	Data flow:
	- Server sends initial notes/settings/activity via live streams
	- User actions call RPCs (createNote, moveNote, etc) over WebSocket
	- RPCs update the database and publish events
	- All connected clients receive events and update their local state

	Deleting a note creates a short-lived server receipt owned by this visitor.
	Undo restores that snapshot through an RPC and publishes it to everyone.
-->
<script>
	import { tick } from 'svelte'
	import { notes, createNote, moveNote, finishNoteMove, editNote, deleteNote, pendingNoteDeletions, undoNoteDeletion, focusNote, tidyNotes, rearrangeNotes, shuffleNotes, groupByAuthor } from '$live/boards/notes'
	import { Layers, LayoutGrid, Shuffle, Users, Sparkles, X } from 'lucide-svelte'
	import { activity } from '$live/boards/activity'
	import { settings, updateSettings } from '$live/boards/settings'
	import { participateBoard } from '$live/boards/cursors'
	import Canvas from '$lib/components/Canvas.svelte'
	import StickyNote from '$lib/components/StickyNote.svelte'
	import PresenceBar from '$lib/components/PresenceBar.svelte'
	import CursorOverlay from '$lib/components/CursorOverlay.svelte'
	import ActivityTicker from '$lib/components/ActivityTicker.svelte'
	import BoardHeader from '$lib/components/BoardHeader.svelte'
	import { isBoardUndoShortcut, startUndoCountdown } from '$lib/client/board-undo'
	import { useVisitorIdentity } from '$lib/visitor-identity'
	import { confirmDestructive } from '$lib/confirm-destructive'

	let { data } = $props()
	const visitor = useVisitorIdentity()
	const boardId = $derived(data.boardId)

	// --- Live streams ---
	// These are reactive: they update automatically when events arrive
	// from the server. $notesStore is an array of notes, $settingsStore
	// is the board settings object, $activityStore is the activity feed.
	// A resumed notes stream gets a fresh loader snapshot: transient movement
	// deliberately has no replay sequence for gap-fill.
	let notesResume = $state(0)
	const notesStore = $derived(notes(boardId, notesResume))
	const settingsStore = $derived(settings(boardId))
	const activityStore = $derived(activity(boardId))
	let participationAttempt = $state(0)
	const participation = $derived(participateBoard(boardId, participationAttempt))
	const participationStatus = $derived(participation.status)
	const participationError = $derived(participation.error)
	const participant = $derived($participation)
	// Read data before checking status so the managed subscription starts.
	// Retained data is not a grant after reconnect: wait for its new reply.
	const boardTopic = $derived(participant?.topic && $participationStatus === 'connected' ? participant.topic : null)

	let notesMayBeStale = false
	$effect(() => {
		const status = $participationStatus
		if (status === 'reconnecting' || status === 'error') notesMayBeStale = true
		else if (status === 'connected' && notesMayBeStale) {
			notesMayBeStale = false
			notesResume += 1
		}
	})

	$effect(() => {
		if ($participationError?.code !== 'OVERLOADED') return
		const currentBoard = boardId
		// Participation is background work: spread retries after admission sheds
		// it, and use a fresh stream argument to retry the failed attachment.
		const timer = setTimeout(() => {
			if (boardId === currentBoard) participationAttempt += 1
		}, 800 + Math.random() * 700)
		return () => clearTimeout(timer)
	})

	/** @type {{id: string, board: string, x: number, y: number, color: string, text: string, saving: boolean} | null} */
	let draft = $state(null)
	/** @type {HTMLElement | undefined} */
	let draftOrigin

	function startDraft(x, y, origin) {
		if (draft?.board === boardId) return
		draftOrigin = origin
		let color = '#fef08a'
		try { color = localStorage.getItem('noteColor') || color } catch { /* use the default color */ }
		draft = { id: crypto.randomUUID(), board: boardId, x, y, color, text: '', saving: false }
	}

	function discardDraft(restoreFocus = false) {
		if (draft?.saving) return
		draft = null
		if (restoreFocus) draftOrigin?.focus()
	}

	async function saveDraft(restoreFocus = false) {
		const current = draft
		if (!current || current.saving) return
		if (!current.text.trim()) {
			discardDraft(restoreFocus)
			return
		}
		current.saving = true
		try {
			await createNote.with({ idempotencyKey: current.id })(current.board, {
				content: current.text, x: current.x, y: current.y, color: current.color
			})
			if (draft === current) {
				draft = null
				if (restoreFocus) draftOrigin?.focus()
			}
		} catch (error) {
			if (draft === current && boardId === current.board) {
				current.saving = false
				reportNoteError(error?.message ?? 'Could not add the note. Try saving again.')
			}
		}
	}

	function onDraftKey(event) {
		if (event.key === 'Escape') {
			event.preventDefault()
			event.stopPropagation()
			discardDraft(true)
		} else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
			event.preventDefault()
			void saveDraft(true)
		}
	}

	function focusDraft(node) { node.focus() }

	$effect(() => {
		if (draft && draft.board !== boardId) draft = null
	})

	// --- Note creation ---
	// Double-click the canvas to open a local draft at that position.
	// Account for scroll offset so notes land where you clicked,
	// not where the viewport thinks you clicked.
	function handleCanvasDoubleClick(e) {
		const canvas = e.currentTarget
		if (e.target !== canvas) return
		const rect = canvas.getBoundingClientRect()
		const x = Math.max(0, Math.min(canvas.clientWidth - 208, e.clientX - rect.left)) + canvas.scrollLeft
		startDraft(x, e.clientY - rect.top + canvas.scrollTop, canvas)
	}

	// Header "+ Note": the keyboard/touch route to creation. Lands in the
	// upper-left region with a small scatter so repeated presses don't stack
	// notes into one invisible pile.
	function handleAddNote(event) {
		startDraft(40 + Math.floor(Math.random() * 55), 70 + Math.floor(Math.random() * 85), event.currentTarget)
	}

	// Receipts come from the server, including after navigation or reload.
	let deletions = $state([])
	let usedReceipts = new Set()
	const localDeadline = (item, requestedAt) => ({ ...item, expiresAt: requestedAt + item.remainingMs })
	let undoBusy = $state(false)
	let noteError = $state('')
	let noteAnnouncement = $state('')
	let announcementVersion = 0

	async function announceNote(message) {
		const version = ++announcementVersion
		noteAnnouncement = ''
		await tick()
		// Leave the empty region visible across frames before repeating its text.
		await new Promise((resolve) => setTimeout(resolve, 100))
		if (version === announcementVersion) noteAnnouncement = message
	}

	function reportNoteError(message) {
		noteError = message
		void announceNote(message)
	}
	let clock = $state(Date.now())
	const undoable = $derived(deletions.filter((item) => item.expiresAt > clock))
	const latestDeletion = $derived(undoable[0])

	$effect(() => {
		const currentBoard = boardId
		let active = true
		deletions = []
		noteError = ''
		void announceNote('')
		usedReceipts = new Set()
		const requestedAt = Date.now()
		pendingNoteDeletions(currentBoard).then((items) => {
			if (active) deletions = [...deletions, ...items.filter((item) => !usedReceipts.has(item.token) && !deletions.some((own) => own.token === item.token)).map((item) => localDeadline(item, requestedAt))]
		}).catch((error) => { if (active) reportNoteError(error?.message ?? 'Could not load recent deletions') })
		return () => { active = false }
	})

	$effect(() => startUndoCountdown(deletions.map((item) => item.expiresAt), (now) => { clock = now }))

	$effect(() => {
		if (!noteError) return
		const timer = setTimeout(() => { noteError = '' }, 6000)
		return () => clearTimeout(timer)
	})

	async function handleDelete(noteId) {
		const currentBoard = boardId
		const requestedAt = Date.now()
		noteError = ''
		try {
			const receipt = await deleteNote(currentBoard, noteId)
			if (currentBoard === boardId && !usedReceipts.has(receipt.token)) {
				deletions = [localDeadline(receipt, requestedAt), ...deletions.filter((item) => item.token !== receipt.token)]
				const count = deletions.filter((item) => item.expiresAt > Date.now()).length
				void announceNote(count > 1 ? `Note deleted. ${count} note deletions can be undone.` : 'Note deleted.')
			}
		} catch (error) {
			if (currentBoard === boardId) reportNoteError(error?.message ?? 'Could not delete the note')
		}
	}

	async function undoDeletion() {
		if (!latestDeletion || undoBusy) return
		const { token } = latestDeletion
		const currentBoard = boardId
		undoBusy = true
		noteError = ''
		try {
			await undoNoteDeletion(currentBoard, token)
			if (currentBoard === boardId) {
				usedReceipts.add(token)
				deletions = deletions.filter((item) => item.token !== token)
				void announceNote('Note restored.')
			}
		} catch (error) {
			if (currentBoard === boardId) {
				reportNoteError(error?.message ?? 'Could not undo the deletion')
				if (error?.code === 'CONFLICT') {
					usedReceipts.add(token)
					deletions = deletions.filter((item) => item.token !== token)
				}
			}
		} finally { undoBusy = false }
	}

	function handleUndoKey(event) {
		if (!latestDeletion || undoBusy || !isBoardUndoShortcut(event)) return
		event.preventDefault()
		void undoDeletion()
	}

	// --- Drag handling ---
	// store.mutate applies the optimistic position to the displayed value
	// immediately and queues the server roundtrip. The server's confirming
	// 'updated' event absorbs the queue entry by note_id (crud merge), so
	// no manual snap-back protection or local-position bookkeeping needed.
	const movePromises = new Map()
	const moveCompletions = new Map()

	function handleMove(noteId, x, y) {
		const pending = notesStore.mutate(
			() => moveNote(boardId, noteId, x, y),
			(current) => current.map(n => n.note_id === noteId ? { ...n, x, y } : n)
		)
		movePromises.set(noteId, pending)
		pending.then(() => {
			if (movePromises.get(noteId) === pending) movePromises.delete(noteId)
		}, () => {
			if (movePromises.get(noteId) === pending) movePromises.delete(noteId)
		})
	}

	function handleMoveEnd(noteId, x, y) {
		let state = moveCompletions.get(noteId)
		if (!state) {
			state = { running: false, pending: null, promise: null }
			moveCompletions.set(noteId, state)
		}
		state.pending = { x, y }
		if (state.running) return state.promise
		state.running = true
		state.promise = (async () => {
			while (state.pending) {
				const next = state.pending
				state.pending = null
				await movePromises.get(noteId)?.catch(() => {})
				try { await finishNoteMove(boardId, noteId, next.x, next.y) }
				catch (error) {
					if (error?.code === 'NOT_FOUND') state.pending = null
					else reportNoteError(error?.message ?? 'Could not finish moving the note')
				}
			}
		})().finally(() => {
			if (moveCompletions.get(noteId) === state) moveCompletions.delete(noteId)
		})
		return state.promise
	}

	// --- Z-ordering ---
	// Clicking a note brings it to the front by setting z_index = max + 1.
	function bringToFront(noteId) {
		const maxZ = Math.max(0, ...($notesStore ?? []).map(n => n.z_index ?? 0))
		focusNote(boardId, noteId, maxZ + 1)
	}

	// --- Arrangement feedback ---
	// The FAB actions rewrite every note in one call. A failure is shown
	// rather than left as an unhandled rejection only the console sees. A
	// fresh object per failure restarts the timer when the message repeats.
	let arrangeError = $state(/** @type {{ message: string } | null} */ (null))
	let arrangementsOpen = $state(false)
	let arrangementTrigger = $state()
	let arranging = $state(false)

	function closeArrangements() {
		arrangementsOpen = false
		arrangementTrigger?.focus()
	}

	async function arrange(label, action) {
		if (arranging || !confirmDestructive(label + '?')) return
		closeArrangements()
		arranging = true
		try {
			await action(boardId)
		} catch (err) {
			arrangeError = { message: err?.message ?? String(err) }
		} finally { arranging = false }
	}

	$effect(() => {
		if (!arrangeError) return
		const timer = setTimeout(() => { arrangeError = null }, 6000)
		return () => clearTimeout(timer)
	})

	// --- Rate limit feedback ---
	// If the user sends too many requests, the server returns a
	// RATE_LIMITED error with a countdown. We show a toast with the
	// remaining seconds.
	let rateLimitCountdown = $state(0)

	$effect(() => {
		const msg = $notesStore?.error?.message
		if (!msg) return
		const match = msg.match(/Retry in (\d+)s/)
		if (!match) return
		rateLimitCountdown = parseInt(match[1])
		const timer = setInterval(() => {
			rateLimitCountdown--
			if (rateLimitCountdown <= 0) clearInterval(timer)
		}, 1000)
		return () => clearInterval(timer)
	})

</script>

<svelte:window onkeydown={(event) => {
	if (event.key === 'Escape' && draft?.board === boardId && !draft.saving) {
		event.preventDefault()
		discardDraft(true)
	} else if (event.key === 'Escape' && arrangementsOpen) {
		event.preventDefault()
		closeArrangements()
	} else handleUndoKey(event)
}} />

<span class="sr-only" role="status" aria-atomic="true" data-testid="board-note-announcement">{noteAnnouncement}</span>

<main class="flex min-h-0 flex-1 flex-col">
<!-- Loading state: notes stream hasn't returned data yet -->
{#if $notesStore === undefined}
	<div class="flex justify-center items-center h-[80vh]">
		<span class="loading loading-spinner loading-lg"></span>
	</div>
<!-- Error state: something went wrong (but not rate limiting) -->
{:else if $notesStore?.error && !$notesStore.error.message?.includes('Retry')}
	<div class="alert alert-error m-4">{$notesStore.error.message}</div>
<!-- Normal state: board is loaded -->
{:else}
	<div class="flex min-h-0 flex-1 flex-col" data-testid="board-workspace">
	<BoardHeader
		settings={$settingsStore}
		onUpdate={(fields) => updateSettings(boardId, fields).catch(error => reportNoteError(error?.message ?? 'Could not update the board'))}
		onAddNote={handleAddNote}
	>
		<PresenceBar topic={boardTopic} />
	</BoardHeader>
	<p class="px-3 py-1 text-xs opacity-70" data-testid="board-undo-help">
		Undo your note deletions for 30 seconds, including after reloading (Ctrl/Cmd+Z outside text fields).
		Creating, editing, moving and arranging notes are not undone. No redo.
	</p>

	<Canvas
		background={$settingsStore?.background ?? '#f5f5f4'}
		ondblclick={handleCanvasDoubleClick}
		topic={boardTopic}
		noteCount={($notesStore?.length ?? 0) + (draft ? 1 : 0)}
	>
		{#each $notesStore ?? [] as note (note.note_id)}
			<StickyNote
				{note}
				zIndex={note.z_index ?? 0}
				onMove={(x, y) => handleMove(note.note_id, x, y)}
				onMoveEnd={(x, y) => { void handleMoveEnd(note.note_id, x, y) }}
				onEdit={(fields) => editNote(boardId, note.note_id, fields).catch(error => reportNoteError(error?.message ?? 'Could not update the note'))}
				onDelete={() => handleDelete(note.note_id)}
				onFocus={() => bringToFront(note.note_id)}
			/>
		{/each}

		{#if draft?.board === boardId}
			{#key draft.id}
				<form
					class="absolute z-[1000] w-52 rounded-lg border border-black/15 p-3 text-black shadow-lg"
					style:left="{draft.x}px"
					style:top="{draft.y}px"
					style:background={draft.color}
					aria-label="New note draft"
					onsubmit={(event) => { event.preventDefault(); void saveDraft(true) }}
					onfocusout={(event) => {
						const next = event.relatedTarget
						if (!(next instanceof Node) || !event.currentTarget.contains(next)) void saveDraft()
					}}
				>
					<textarea
						class="w-full min-h-20 max-h-36 resize-none break-words bg-transparent text-sm outline-offset-2 [field-sizing:content]"
						aria-label="New note text"
						placeholder="Write a note…"
						maxlength="2000"
						bind:value={draft.text}
						readonly={draft.saving}
						onkeydown={onDraftKey}
						use:focusDraft
					></textarea>
					<div class="mt-1 flex justify-end gap-1">
						<button type="button" class="btn btn-ghost btn-xs pointer-coarse:min-h-11" disabled={draft.saving} onclick={() => discardDraft(true)}>Cancel</button>
						<button type="submit" class="btn btn-neutral btn-xs pointer-coarse:min-h-11" disabled={draft.saving}>{draft.saving ? 'Saving…' : 'Save note'}</button>
					</div>
				</form>
			{/key}
		{/if}

		<CursorOverlay topic={boardTopic} userId={visitor.confirmed ? visitor.current.id : null} />
	</Canvas>

	<ActivityTicker items={$activityStore} />
	</div>

	<!--
		FAB (Floating Action Button) menu for board arrangement actions.
		The trigger opens the actions, then confirmation protects the shared board.
	-->
	<div class="fixed bottom-7 end-3 z-30 flex flex-col-reverse items-end gap-2 sm:end-5" onfocusout={(event) => {
		const next = event.relatedTarget
		if (!(next instanceof Node) || !event.currentTarget.contains(next)) arrangementsOpen = false
	}}>
		<button
			type="button"
			bind:this={arrangementTrigger}
			class="btn btn-lg btn-circle btn-primary fab-trigger tooltip tooltip-left"
			data-tip={arrangementsOpen ? 'Close arrangement actions' : 'Arrange board'}
			aria-label={arrangementsOpen ? 'Close arrangement actions' : 'Arrange board'}
			aria-expanded={arrangementsOpen}
			aria-disabled={arranging}
			onclick={(event) => {
				if (arranging) return
				arrangementsOpen = !arrangementsOpen
				event.currentTarget.focus()
			}}
		>
			{#if arrangementsOpen}<X size={20} />{:else}<Sparkles size={22} />{/if}
		</button>
		{#if arrangementsOpen}
		<div class="tooltip tooltip-left" data-tip="Tidy z-order">
			<button type="button" class="btn btn-lg btn-circle btn-secondary" aria-label="Tidy z-order" onclick={() => arrange('Tidy z-order', tidyNotes)}>
				<Layers size={20} />
			</button>
		</div>
		<div class="tooltip tooltip-left" data-tip="Re-arrange by color">
			<button type="button" class="btn btn-lg btn-circle btn-accent" aria-label="Re-arrange by color" onclick={() => arrange('Re-arrange by color', rearrangeNotes)}>
				<LayoutGrid size={20} />
			</button>
		</div>
		<div class="tooltip" data-tip="Shuffle notes">
			<button type="button" class="btn btn-lg btn-circle btn-neutral" aria-label="Shuffle notes" onclick={() => arrange('Shuffle notes', shuffleNotes)}>
				<Shuffle size={20} />
			</button>
		</div>
		<div class="tooltip tooltip-top" data-tip="Group by author">
			<button type="button" class="btn btn-lg btn-circle btn-info" aria-label="Group by author" onclick={() => arrange('Group by author', groupByAuthor)}>
				<Users size={20} />
			</button>
		</div>
		{/if}
	</div>
{/if}
</main>

<style>
	/* FAB hover/press animations */
	.fab-trigger {
		transition: transform 0.2s ease, box-shadow 0.2s ease, opacity 0.3s ease, rotate 0.3s ease;
	}
	.fab-trigger:hover {
		transform: scale(1.12) rotate(15deg);
		box-shadow: 0 0 16px rgba(99, 102, 241, 0.5);
	}
	.fab-trigger:active {
		transform: scale(0.92) rotate(-10deg);
	}
</style>

<!-- Arrangement failure toast -->
{#if arrangeError}
	<div class="toast toast-top toast-center z-50" data-testid="arrange-error">
		<div class="alert alert-error shadow-lg" role="alert">
			<span>Could not arrange the board: {arrangeError.message}</span>
		</div>
	</div>
{/if}

<!-- Rate limit toast -->
{#if rateLimitCountdown > 0}
	<div class="toast toast-top toast-center z-50">
		<div class="alert alert-warning shadow-lg">
			<span>Slow down! Retry in {rateLimitCountdown}s</span>
		</div>
	</div>
{/if}

{#if latestDeletion || noteError}
	<div class="toast toast-bottom toast-center z-50" data-testid="board-undo-toast">
		<div class="alert shadow-lg">
			{#if noteError}<span>{noteError}</span>{/if}
			{#if latestDeletion}
				<span>Note deleted.</span>
				<span>Undo available for {Math.max(0, Math.ceil((latestDeletion.expiresAt - clock) / 1000))}s.</span>
				<button class="btn btn-sm" data-testid="board-undo" disabled={undoBusy} onclick={undoDeletion}>Undo</button>
			{/if}
		</div>
	</div>
{/if}
