<!--
	StickyNote - a draggable, editable sticky note card.

	Interaction model:
	- Click: brings to front (z-index)
	- Drag: moves the note (pointer capture for smooth dragging)
	- Double-click: enters edit mode (shows textarea)
	- Blur saves an edit. Escape cancels it.
	- Hover: shows delete (X) and color picker (palette) buttons

	The note doesn't own its data - it receives everything via props
	and calls parent callbacks (onMove, onEdit, onDelete, onFocus) to
	request changes. The parent then sends RPCs to the server, which
	publishes events to all connected clients.
-->
<script>
	import { onDestroy, tick } from 'svelte'
	import { Palette, X } from '@lucide/svelte'
	let { note, x = note.x, y = note.y, zIndex = 1, visible = true, movingRemotely = false, onMove, onMoveEnd, onEdit, onDelete, onFocus } = $props()
	let dragging = $state(false)
	let editing = $state(false)
	let editValue = $state('')
	let originalContent = ''
	let surface = $state()
	let showColors = $state(false)
	let hasFocus = $state(false)
	let anchorX = $state(0)
	let anchorY = $state(0)
	const left = $derived(dragging ? anchorX : movingRemotely ? note.x : x)
	const top = $derived(dragging ? anchorY : movingRemotely ? note.y : y)
	let offsetX = 0
	let offsetY = 0

	const NOTE_COLORS = ['#fef08a', '#bbf7d0', '#bfdbfe', '#fbcfe8', '#fed7aa', '#e9d5ff']

	// --- Drag handling ---
	// Uses pointer capture so the note keeps receiving events even if
	// the cursor moves outside the element (fast dragging).
	//
	// pointermove fires at the input device's native rate (500-1000Hz on
	// modern trackpads / high-poll-rate mice). Without coalescing, every
	// firing called onMove -> moveNote RPC, flooding the server at 1000
	// req/sec per drag and tripping the PUBLISH_RATE pressure signal:
	// admission control then sheds the background-class moveNote handler
	// entirely, observers freeze for the duration of the pressure window,
	// and the drag only resumes broadcasting once the local drag slows.
	// rAF batching caps outbound at display-refresh rate (60Hz on a 60Hz
	// monitor, 120Hz on a 120Hz monitor) which keeps us well clear of
	// the pressure floor. Same pattern Canvas uses for cursor capture.

	let moveFrame = null
	let lastX = 0, lastY = 0
	let clientX = 0, clientY = 0
	let pointerId = null
	let scrollArea
	let scrollX = 0, scrollY = 0

	function flushMove() {
		moveFrame = null
		const nextX = Math.round(clientX - offsetX + scrollX)
		const nextY = Math.round(clientY - offsetY + scrollY)
		if (nextX === lastX && nextY === lastY) return
		lastX = nextX
		lastY = nextY
		onMove(note.note_id, lastX, lastY)
	}

	function scheduleMove() {
		if (moveFrame === null) moveFrame = requestAnimationFrame(flushMove)
	}

	function readScroll() {
		scrollX = scrollArea.scrollLeft
		scrollY = scrollArea.scrollTop
	}

	function onScroll() {
		readScroll()
		scheduleMove()
	}

	function stopTracking() {
		scrollArea?.removeEventListener('scroll', onScroll)
		if (moveFrame !== null) cancelAnimationFrame(moveFrame)
		moveFrame = null
	}

	onDestroy(stopTracking)

	function onPointerDown(e) {
		if (editing || dragging) return
		onFocus(note.note_id)
		anchorX = lastX = x
		anchorY = lastY = y
		scrollArea = e.currentTarget.parentElement
		clientX = e.clientX
		clientY = e.clientY
		readScroll()
		offsetX = clientX - x + scrollX
		offsetY = clientY - y + scrollY
		scrollArea.addEventListener('scroll', onScroll, { passive: true })
		pointerId = e.pointerId
		dragging = true
		e.currentTarget.setPointerCapture(pointerId)
	}

	function onPointerMove(e) {
		if (!dragging || e.pointerId !== pointerId) return
		clientX = e.clientX
		clientY = e.clientY
		scheduleMove()
	}

	function finishDrag(e) {
		if (!dragging || e.pointerId !== pointerId) return
		stopTracking()
		readScroll()
		if (e.type === 'pointerup') {
			clientX = e.clientX
			clientY = e.clientY
		}
		flushMove()
		dragging = false
		pointerId = null
		onMoveEnd?.(note.note_id, lastX, lastY)
	}

	// --- Edit handling ---

	function startEditing() {
		if (editing) return
		originalContent = note.content ?? ''
		editValue = originalContent
		editing = true
	}

	/**
	 * Focus the editor as it mounts and put the caret at the end.
	 *
	 * `autofocus` is honoured when the parser reaches an element, not when one
	 * is inserted into a document that has already loaded, so a note entering
	 * edit mode rendered a textarea with no caret in it: the text swapped for
	 * the editor, the first keystrokes went nowhere, and it took a second click
	 * inside to actually type. Focusing on mount is the thing the attribute
	 * only looked like it was doing.
	 *
	 * The caret goes to the end rather than selecting the content, because this
	 * opens on an existing note as often as on a new one and selecting would
	 * make the next keystroke destroy what is already there.
	 */
	function focusEditor(node) {
		node.focus()
		const end = node.value.length
		node.setSelectionRange(end, end)
	}

	function stopEditing(save) {
		if (!editing) return
		editing = false
		if (save && editValue.trim() && editValue !== originalContent) onEdit(note.note_id, { content: editValue })
	}

	async function onEditorKey(e) {
		if (e.key !== 'Escape' && !(e.key === 'Enter' && (e.ctrlKey || e.metaKey))) return
		e.preventDefault()
		e.stopPropagation()
		stopEditing(e.key !== 'Escape')
		await tick()
		surface?.focus()
	}

	/** Prevent drag start when clicking buttons inside the note. */
	function stopDrag(e) {
		e.stopPropagation()
	}

	// Keyboard: a focused note nudges with the arrow keys - the non-pointer
	// counterpart to dragging. Skipped while the textarea is editing.
	function onNoteKeyDown(e) {
		if (editing || e.target !== e.currentTarget) return
		if (e.key === 'Enter' || e.key === 'F2') {
			e.preventDefault()
			startEditing()
			return
		}
		const step = e.shiftKey ? 40 : 10
		let dx = 0, dy = 0
		if (e.key === 'ArrowLeft') dx = -step
		else if (e.key === 'ArrowRight') dx = step
		else if (e.key === 'ArrowUp') dy = -step
		else if (e.key === 'ArrowDown') dy = step
		else return
		e.preventDefault()
		const nextX = Math.max(0, x + dx)
		const nextY = Math.max(0, y + dy)
		onMove(note.note_id, nextX, nextY)
		onMoveEnd?.(note.note_id, nextX, nextY)
	}

	// Close the color picker when clicking anywhere else.
	$effect(() => {
		if (!showColors) return
		function close() { showColors = false }
		window.addEventListener('pointerdown', close)
		return () => window.removeEventListener('pointerdown', close)
	})
</script>

{#if visible || dragging || editing || hasFocus}
<!-- The group is a focus stop for keyboard editing and moving the whole note. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
	bind:this={surface}
	class="absolute w-52 min-h-36 max-h-60 rounded-lg shadow-md shadow-black/20 select-none border border-black/15
				 transition-shadow hover:shadow-lg hover:shadow-black/30 group flex flex-col text-black touch-none"
	style:left="{left}px"
	style:top="{top}px"
	style:transform={dragging || movingRemotely ? `translate3d(${x - left}px, ${y - top}px, 0)` : undefined}
	style:will-change={dragging || movingRemotely ? 'transform' : undefined}
	style:contain="layout style"
	style:background={note.color}
	style:cursor={editing ? 'auto' : dragging ? 'grabbing' : 'grab'}
	style:z-index={dragging ? 999 : zIndex}
	tabindex="0"
	role="group"
	aria-label="Sticky note"
	data-testid="board-note"
	data-note-id={note.note_id}
	onfocusin={() => { hasFocus = true }}
	onfocusout={(event) => { hasFocus = event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget) }}
	onpointerdown={onPointerDown}
	onpointermove={onPointerMove}
	onpointerup={finishDrag}
	onpointercancel={finishDrag}
	onlostpointercapture={finishDrag}
	onkeydown={onNoteKeyDown}
	ondblclick={(e) => { e.stopPropagation(); startEditing() }}
>
	<!-- Content area -->
	<div class="min-h-0 flex-1 px-3 pt-2">
		{#if editing}
			<textarea
				class="w-full min-h-20 max-h-36 bg-transparent resize-none outline-offset-2 text-sm
							 break-words whitespace-pre-wrap [field-sizing:content]"
				aria-label="Edit note text"
				bind:value={editValue}
				use:focusEditor
				onblur={() => stopEditing(true)}
				onkeydown={onEditorKey}
			></textarea>
		{:else}
			<!-- Text can scroll vertically while horizontal touch movement drags the note. -->
			<p class="text-sm whitespace-pre-wrap break-words min-h-8 max-h-36 overflow-y-auto touch-pan-y"
			>{note.content || 'Double-click to edit'}</p>
		{/if}
	</div>

	<!-- Keep controls and attribution in their own row, below the text. -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<!-- On mobile, controls are always visible (no hover on touch devices) -->
	<div class="flex shrink-0 items-center gap-1 px-2 py-1" onpointerdown={stopDrag}>
		<span class="mr-auto min-w-0 truncate text-xs opacity-60">{note.creator_name}</span>
		<!-- Compact on fine pointers, 44px where taps land; the color popover trades its row for a grid on coarse pointers so full-size dots still fit the note. -->
		<button
			type="button"
			class="w-6 h-6 flex items-center justify-center rounded-full text-black/60 hover:text-black hover:bg-black/10 transition-colors pointer-coarse:min-h-11 pointer-coarse:min-w-11"
			aria-label="Pick color"
			aria-expanded={showColors}
			onclick={() => showColors = !showColors}
		><Palette size={14} /></button>
		<button
			type="button"
			class="w-6 h-6 flex items-center justify-center rounded-full text-black/60 hover:text-black hover:bg-black/10 transition-colors pointer-coarse:min-h-11 pointer-coarse:min-w-11"
			onclick={() => onDelete(note.note_id)}
			aria-label="Delete note"
		><X size={14} /></button>
	</div>

	<!-- Color picker dropdown -->
	{#if showColors}
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<!-- Anchored above the note so the coarse-pointer grid grows upward instead of covering the controls. -->
		<div class="absolute bottom-full mb-1.5 right-0 flex gap-1 pointer-coarse:grid pointer-coarse:grid-cols-3 pointer-coarse:gap-1.5 bg-white/90 backdrop-blur-sm rounded-lg p-1.5 shadow-lg" onpointerdown={stopDrag}>
			{#each NOTE_COLORS as c}
				<button
					class="w-6 h-6 rounded-full border-2 hover:scale-125 transition-transform pointer-coarse:w-11 pointer-coarse:h-11 {note.color === c ? 'border-black/30' : 'border-black/10'}"
					style:background={c}
					aria-label="Set color to {c}"
					onclick={() => { onEdit(note.note_id, { color: c }); showColors = false }}
				></button>
			{/each}
		</div>
	{/if}
</div>
{/if}
