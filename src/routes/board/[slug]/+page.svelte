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
	import { tick, untrack } from 'svelte'
	import { status as wsStatus } from 'svelte-adapter-uws/client'
	import { SvelteMap } from 'svelte/reactivity'
	import { notes, noteMoves, createNote, moveNote, finishNoteMove, editNote, deleteNote, pendingNoteDeletions, undoNoteDeletion, focusNote, tidyNotes, rearrangeNotes, shuffleNotes, groupByAuthor } from '$live/boards/notes'
	import { Layers, LayoutGrid, Shuffle, Users, Sparkles, X } from '@lucide/svelte'
	import { activity } from '$live/boards/activity'
	import { settings, updateSettings } from '$live/boards/settings'
	import { participateBoard } from '$live/boards/cursors'
	import Canvas from '$lib/components/Canvas.svelte'
	import StickyNote from '$lib/components/StickyNote.svelte'
	import PresenceBar from '$lib/components/PresenceBar.svelte'
	import CursorOverlay from '$lib/components/CursorOverlay.svelte'
	import ActivityTicker from '$lib/components/ActivityTicker.svelte'
	import BoardHeader from '$lib/components/BoardHeader.svelte'
	import { boardNotes } from '$lib/client/board-notes'
	import { isTemporaryRefusal, refusalDelay } from '$lib/refusal-retry'
	import { startNoteCountdown } from '$lib/client/board-rate-limit'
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
	const notesStore = $derived(boardNotes(notes(boardId, notesResume)))
	const notesError = $derived(notesStore.error)
	const noteRows = $derived($notesStore)
	const noteMovesStore = $derived(noteMoves(boardId))
	const settingsStore = $derived(settings(boardId))
	const activityStore = $derived(activity(boardId))
	let participationAttempt = $state(0)
	const participation = $derived(participateBoard(boardId, participationAttempt))
	const participationStatus = $derived(participation.status)
	const participationError = $derived(participation.error)
	const participant = $derived($participation)
	// Read data before checking status so the managed subscription starts.
	// Retained data is not a grant after reconnect: wait for its new reply.
	// Remount presence and cursors only after switching to fresh notes.
	// Mounting twice can discard the first roster during the snapshot cooldown.
	let notesMayBeStale = $state(false)
	// The stream can retain "connected" until the next socket opens. Release
	// its plugins on disconnect, while keeping them on a suspended live socket.
	const boardTopic = $derived(
		participant?.topic && $participationStatus === 'connected' && !notesMayBeStale &&
		($wsStatus === 'open' || $wsStatus === 'suspended') ? participant.topic : null
	)

	$effect(() => {
		const status = $participationStatus
		if (status === 'reconnecting' || status === 'error') notesMayBeStale = true
		else if (status === 'connected' && notesMayBeStale) {
			notesMayBeStale = false
			notesResume += 1
		}
	})

	let failedAttempts = 0
	$effect(() => {
		const error = $participationError
		if (!error) {
			if ($participationStatus === 'connected') failedAttempts = 0
			return
		}
		if (!isTemporaryRefusal(error) && error.code !== 'REALTIME_UNAVAILABLE') return
		const currentBoard = boardId
		// A refused attachment stays failed on a healthy socket. Give the
		// server time to recover, then request a fresh participation stream.
		const timer = setTimeout(() => {
			if (boardId !== currentBoard) return
			failedAttempts++
			participationAttempt += 1
		}, refusalDelay(error, failedAttempts))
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

	// Safari and Firefox on macOS do not focus a pressed button: the press
	// moves focus to the canvas or clears it, so the draft's focusout would
	// publish it before Cancel or Save runs. Keeping focus where it is lets
	// the click decide; keyboard activation never sends a mousedown.
	function keepDraftFocus(event) { event.preventDefault() }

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
	// Transient drags flow over the volatile noteMoves stream as compact
	// { note_id, x, y } deltas without touching $notesStore. Local drags update
	// localPositions immediately via fine-grained SvelteMap keys and send
	// fire-and-forget moveNote frames; finishNoteMove persists and publishes the
	// authoritative row on the notes stream.
	const moveCompletions = new Map()
	const localMoveGens = new Map()
	const serverNoteSeqs = new Map()
	const settleTimers = new Map()
	const localPositions = new SvelteMap()
	const livePositions = new SvelteMap()

	function clearSettleTimer(noteId) {
		const timer = settleTimers.get(noteId)
		if (timer !== undefined) {
			clearTimeout(timer)
			settleTimers.delete(noteId)
		}
	}

	function clearAllSettleTimers() {
		for (const timer of settleTimers.values()) clearTimeout(timer)
		settleTimers.clear()
	}

	$effect(() => () => clearAllSettleTimers())

	$effect(() => {
		const store = noteMovesStore
		return store.subscribe((delta) => {
			if (!delta || typeof delta.note_id !== 'string') return
			untrack(() => {
				const local = localPositions.get(delta.note_id)
				if (local && !local.settled) return
				livePositions.set(delta.note_id, { x: delta.x, y: delta.y })
			})
		})
	})

	let prevBoardId = null
	let prevNotesResume = -1
	let hadLoadedNotes = false
	const prevNoteRefs = new Map()
	$effect(() => {
		const currentBoard = boardId
		const resume = notesResume
		const list = $notesStore
		untrack(() => {
			if (currentBoard !== prevBoardId || resume !== prevNotesResume) {
				livePositions.clear()
				if (currentBoard !== prevBoardId) {
					clearAllSettleTimers()
					localPositions.clear()
					localMoveGens.clear()
					serverNoteSeqs.clear()
				}
				prevNoteRefs.clear()
				hadLoadedNotes = false
				prevBoardId = currentBoard
				prevNotesResume = resume
			}
			if (!Array.isArray(list)) return
			if (!hadLoadedNotes) {
				hadLoadedNotes = true
				livePositions.clear()
				for (const [id, local] of localPositions) {
					if (local.settled) {
						clearSettleTimer(id)
						localPositions.delete(id)
					}
				}
				for (let i = 0; i < list.length; i++) prevNoteRefs.set(list[i].note_id, list[i])
				return
			}
			const needsPrune = livePositions.size > 0 || localPositions.size > 0 || prevNoteRefs.size > list.length
			const seen = needsPrune ? new Set() : null
			for (let i = 0; i < list.length; i++) {
				const item = list[i]
				const id = item.note_id
				if (seen) seen.add(id)
				if (prevNoteRefs.get(id) !== item) {
					prevNoteRefs.set(id, item)
					serverNoteSeqs.set(id, (serverNoteSeqs.get(id) ?? 0) + 1)
					livePositions.delete(id)
					const local = localPositions.get(id)
					if (local?.settled) {
						clearSettleTimer(id)
						localPositions.delete(id)
					}
				}
			}
			if (seen) {
				for (const id of livePositions.keys()) {
					if (!seen.has(id)) livePositions.delete(id)
				}
				for (const id of localPositions.keys()) {
					if (!seen.has(id)) {
						clearSettleTimer(id)
						localPositions.delete(id)
					}
				}
				for (const id of prevNoteRefs.keys()) {
					if (!seen.has(id)) {
						prevNoteRefs.delete(id)
						serverNoteSeqs.delete(id)
					}
				}
			}
		})
	})

	function handleMove(noteId, x, y) {
		const gen = (localMoveGens.get(noteId) ?? 0) + 1
		localMoveGens.set(noteId, gen)
		clearSettleTimer(noteId)
		localPositions.set(noteId, { x, y, settled: false, gen })
		livePositions.delete(noteId)
		moveNote.fireAndForget(boardId, noteId, x, y)
	}

	function handleMoveEnd(noteId, x, y) {
		const currentBoard = boardId
		const gen = (localMoveGens.get(noteId) ?? 0) + 1
		localMoveGens.set(noteId, gen)
		clearSettleTimer(noteId)
		localPositions.set(noteId, { x, y, settled: false, gen })
		let state = moveCompletions.get(noteId)
		if (!state) {
			state = { running: false, pending: null, promise: null }
			moveCompletions.set(noteId, state)
		}
		state.pending = { x, y, gen }
		if (state.running) return state.promise
		state.running = true
		state.promise = (async () => {
			while (state.pending) {
				const next = state.pending
				state.pending = null
				const seqBefore = serverNoteSeqs.get(noteId) ?? 0
				try {
					const saved = await finishNoteMove(currentBoard, noteId, next.x, next.y)
					if (currentBoard === boardId && !state.pending && localMoveGens.get(noteId) === next.gen) {
						const sx = saved?.x ?? next.x
						const sy = saved?.y ?? next.y
						const seqAfter = serverNoteSeqs.get(noteId) ?? 0
						const current = Array.isArray($notesStore) ? $notesStore.find(n => n.note_id === noteId) : null
						if (seqAfter > seqBefore || (current && current.x === sx && current.y === sy)) {
							clearSettleTimer(noteId)
							localPositions.delete(noteId)
						} else {
							localPositions.set(noteId, { x: sx, y: sy, settled: true, gen: next.gen })
							clearSettleTimer(noteId)
							settleTimers.set(noteId, setTimeout(() => {
								settleTimers.delete(noteId)
								const held = localPositions.get(noteId)
								if (held?.settled && held.gen === next.gen) localPositions.delete(noteId)
							}, 2000))
						}
					}
				} catch (error) {
					if (currentBoard === boardId && !state.pending && localMoveGens.get(noteId) === next.gen) {
						clearSettleTimer(noteId)
						localPositions.delete(noteId)
					}
					if (error?.code === 'NOT_FOUND') state.pending = null
					else if (currentBoard === boardId) reportNoteError(error?.message ?? 'Could not finish moving the note')
				}
			}
		})().finally(() => {
			if (moveCompletions.get(noteId) === state) moveCompletions.delete(noteId)
		})
		return state.promise
	}

	function handleEdit(noteId, fields) {
		return editNote(boardId, noteId, fields).catch(error => reportNoteError(error?.message ?? 'Could not update the note'))
	}

	function bringToFront(noteId) {
		let otherMax = -Infinity
		let current
		for (const item of $notesStore ?? []) {
			const z = item.z_index ?? 0
			if (item.note_id === noteId) current = z
			else otherMax = Math.max(otherMax, z)
		}
		if (current !== undefined && current <= otherMax) {
			focusNote(boardId, noteId, Math.max(0, otherMax) + 1).catch(error =>
				reportNoteError(error?.message ?? 'Could not focus the note')
			)
		}
	}

	let viewport = $state.raw(null)
	function setViewport(bounds) { viewport = bounds }
	const cullNotes = $derived(($notesStore?.length ?? 0) > 100)
	// Preserve the scroll range while the farthest notes are unmounted.
	const extent = $derived.by(() => {
		let x = 0, y = 0
		if (!cullNotes) return { x, y }
		for (const note of $notesStore) {
			x = Math.max(x, note.x)
			y = Math.max(y, note.y)
		}
		return { x, y }
	})

	function inViewport(x, y) {
		if (!cullNotes) return true
		if (!viewport) return false
		// 256px of overscan plus room for the card on the leading edges.
		return x >= viewport.x - 512 && x <= viewport.x + viewport.w + 256
			&& y >= viewport.y - 512 && y <= viewport.y + viewport.h + 256
	}

	// Mount an offscreen Tab stop before moving focus. The browser then scrolls
	// the focused control into view, just as it does on a small board.
	let keyboardTarget = $state(null)
	async function handleBoardTab(event) {
		if (!cullNotes || event.key !== 'Tab' || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return
		const canvas = event.currentTarget
		const note = event.target.closest('[data-note-id]')
		let index = 0
		if (note) {
			const controls = note.querySelectorAll('textarea, button')
			if (event.shiftKey ? event.target !== note : event.target !== controls[controls.length - 1]) return
			index = $notesStore.findIndex(item => item.note_id === note.dataset.noteId) + (event.shiftKey ? -1 : 1)
		} else if (event.target !== canvas || event.shiftKey) return

		const next = $notesStore[index]
		if (!next) return
		const selector = `[data-note-id="${next.note_id}"]`
		if (canvas.querySelector(selector)) return
		event.preventDefault()
		keyboardTarget = next.note_id
		await tick()
		const mounted = canvas.querySelector(selector)
		const controls = mounted?.querySelectorAll('textarea, button')
		const target = event.shiftKey && controls?.length ? controls[controls.length - 1] : mounted
		target?.focus()
		keyboardTarget = null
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
		if (arranging || !await confirmDestructive(label + '?')) return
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

	// A refused stream needs a fresh subscription even after the delay expires.
	let rateLimitCountdown = $state(/** @type {number | null} */ (null))
	$effect(() => startNoteCountdown($notesError, seconds => { rateLimitCountdown = seconds }))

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
<!-- Error state: checked before the undefined spinner while the $effect
     above subscribes to $notesStore unconditionally so the stream starts. -->
{#if $notesError && !rateLimitCountdown}
	<div class="alert alert-error m-4" role="alert" data-testid="board-notes-error">
		<span>{rateLimitCountdown === 0 ? 'Too many requests. Try loading the notes again.' : $notesError.message || 'Could not load notes.'}</span>
		<button class="btn btn-sm pointer-coarse:min-h-11" onclick={() => notesResume += 1}>Retry</button>
	</div>
<!-- Loading state: notes stream hasn't returned data yet -->
{:else if noteRows === undefined && !$notesError}
	<div class="flex justify-center items-center h-[80vh]">
		<span class="loading loading-spinner loading-lg"></span>
	</div>
<!-- Normal state: board is loaded -->
{:else if noteRows !== undefined}
	<div class="flex min-h-0 flex-1 flex-col" data-testid="board-workspace">
	<BoardHeader
		settings={$settingsStore}
		onUpdate={(fields) => updateSettings(boardId, fields).catch(error => reportNoteError(error?.message ?? 'Could not update the board'))}
		onAddNote={handleAddNote}
	>
		<PresenceBar topic={boardTopic} />
	</BoardHeader>
	<p class="px-3 py-1 text-xs text-muted" data-testid="board-undo-help">
		Undo your note deletions for 30 seconds, including after reloading (Ctrl/Cmd+Z outside text fields).
		Creating, editing, moving and arranging notes are not undone. No redo.
	</p>

	<Canvas
		background={$settingsStore?.background ?? '#f5f5f4'}
		ondblclick={handleCanvasDoubleClick}
		topic={boardTopic}
		onviewport={setViewport}
		onkeydown={handleBoardTab}
		noteCount={($notesStore?.length ?? 0) + (draft ? 1 : 0)}
	>
		{#if cullNotes}
			<div aria-hidden="true" class="pointer-events-none absolute w-52 h-60" style:left="{extent.x}px" style:top="{extent.y}px"></div>
		{/if}
		{#each $notesStore ?? [] as note (note.note_id)}
			{@const local = localPositions.get(note.note_id)}
			{@const pos = local ?? livePositions.get(note.note_id)}
			<StickyNote
				{note}
				x={pos ? pos.x : note.x}
				y={pos ? pos.y : note.y}
				zIndex={note.z_index ?? 0}
				movingRemotely={!local && !!pos}
				visible={keyboardTarget === note.note_id || inViewport(pos?.x ?? note.x, pos?.y ?? note.y)}
				onMove={handleMove}
				onMoveEnd={handleMoveEnd}
				onEdit={handleEdit}
				onDelete={handleDelete}
				onFocus={bringToFront}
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
						placeholder="Write a note..."
						maxlength="2000"
						bind:value={draft.text}
						readonly={draft.saving}
						onkeydown={onDraftKey}
						use:focusDraft
					></textarea>
					<div class="mt-1 flex justify-end gap-1">
						<button type="button" class="btn btn-ghost btn-xs pointer-coarse:min-h-11" disabled={draft.saving} onmousedown={keepDraftFocus} onclick={() => discardDraft(true)}>Cancel</button>
						<button type="submit" class="btn btn-neutral btn-xs pointer-coarse:min-h-11" disabled={draft.saving} onmousedown={keepDraftFocus}>{draft.saving ? 'Saving...' : 'Save note'}</button>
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
	<div class="toast toast-top toast-center z-50" data-testid="board-notes-countdown">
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
