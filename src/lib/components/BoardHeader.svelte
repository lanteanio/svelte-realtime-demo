<!--
	BoardHeader - board title, background picker, TTL timer, presence.

	On mobile:
	- The full title wraps on its own row
	- Background colors use smaller circles
	- Presence bar shows max 3 avatars
	- Controls wrap below the title when they need more room
-->
<script>
	import CountdownTimer from './CountdownTimer.svelte'
	import { boardTitle } from '$lib/board-title'
	import { Clock, Pencil, Plus } from '@lucide/svelte'

	let { settings, onUpdate, children, onAddNote } = $props()
	let editingTitle = $state(false)
	let renameCancelled = false
	let renameButton = $state()
	function startEditingTitle() {
		renameCancelled = false
		editingTitle = true
	}
	function focusTitle(node) {
		node.focus()
		node.select()
	}

	const BACKGROUNDS = [
		{ value: '#f5f5f4', name: 'Stone' },
		{ value: '#fefce8', name: 'Cream' },
		{ value: '#ecfdf5', name: 'Mint' },
		{ value: '#eff6ff', name: 'Sky' },
		{ value: '#fdf4ff', name: 'Lavender' },
		{ value: '#1e1e2e', name: 'Midnight' }
	]

	const isProtected = $derived(settings?.slug === 'stress-me-out')
</script>

<div class="flex shrink-0 flex-wrap items-center gap-x-2 sm:gap-x-4 gap-y-1 bg-base-100/80 backdrop-blur-sm border-b border-base-300 px-2 sm:px-4 py-1 min-h-8">
	<!-- Title -->
	<div class="w-full min-w-0 lg:w-auto lg:flex-1">
		{#if editingTitle}
			<input
				class="input input-sm w-full"
				aria-label="Board name"
				use:focusTitle
				value={boardTitle(settings)}
				onblur={(e) => {
					editingTitle = false
					if (renameCancelled) {
						renameCancelled = false
						return
					}
					onUpdate({ title: e.target.value })
				}}
				onkeydown={(event) => {
					if (event.key === 'Escape') {
						event.preventDefault()
						renameCancelled = true
						editingTitle = false
						renameButton?.focus()
						return
					}
					if (event.key !== 'Enter') return
					event.preventDefault()
					event.currentTarget.blur()
					renameButton?.focus()
				}}
			/>
		{:else}
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<h1
				class="page-title cursor-pointer hover:underline"
				ondblclick={startEditingTitle}
			>{boardTitle(settings)}</h1>
		{/if}
	</div>
	<button bind:this={renameButton} class="btn btn-ghost btn-xs btn-square" aria-label="Rename board" onclick={startEditingTitle}>
		<Pencil size={14} />
	</button>

	<!-- Keyboard- and touch-reachable note creation; dblclick stays the pointer fast path. -->
	{#if onAddNote}
		<button class="btn btn-ghost btn-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={onAddNote} aria-label="Add note" data-testid="board-add-note">
			<Plus size={14} /> Note
		</button>
	{/if}
	<div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Shared board background">
		<span class="text-xs font-medium">Board background</span>
		{#each BACKGROUNDS as bg}
			<!-- Compact on fine pointers; full 44px circles on coarse ones, flex-wrap absorbs
			     the extra width. A fixed mid-contrast border keeps the light swatches distinct
			     on the dark theme; the active swatch carries a ring plus a checkmark. -->
			{@const selected = settings?.background === bg.value}
			<button
				type="button"
				class="w-6 h-5 rounded border border-black/20 flex items-center justify-center transition-transform hover:scale-110 pointer-coarse:w-11 pointer-coarse:h-11 {selected ? 'ring-2 ring-primary ring-offset-1 ring-offset-base-100' : ''}"
				style:background={bg.value}
				title={bg.name}
				aria-label="Set background to {bg.name}"
				aria-pressed={selected}
				onclick={() => onUpdate({ background: bg.value })}
			>{#if selected}<span class="text-[10px] leading-none" style:color={bg.name === 'Midnight' ? '#ffffffcc' : '#00000099'}>&#10003;</span>{/if}</button>
		{/each}
	</div>

	<!-- TTL timer -->
	{#if !isProtected && settings?.last_activity}
		<div class="flex items-center gap-1 text-muted shrink-0">
			<Clock size={12} />
			<CountdownTimer lastActivity={settings.last_activity} />
		</div>
	{/if}

	<!-- Presence bar (pushed right) -->
	<div class="ml-auto shrink-0">
		{@render children?.()}
	</div>
</div>
