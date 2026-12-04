<!--
	ActivityTicker - bottom bar showing recent board activity.

	Shows the 5 most recent actions (note created, edited, deleted, etc).
	Items are ephemeral - they come from the activity live stream, not
	from the database. If you refresh the page, the ticker starts empty.

	Each entry has a colored dot (matching the user's identity color),
	the user's name, and a short description of what they did.
-->
<script>
	let { items = [] } = $props()
	// Show the 5 newest entries, most recent first
	const latest = $derived(items.slice(-5).toReversed())
</script>

<div data-testid="board-activity" class="shrink-0 bg-base-200/80 backdrop-blur-sm
						border-t border-base-300 px-4 py-1.5 flex gap-6 overflow-hidden text-xs">
	{#each latest as item (item.id)}
		<span class="whitespace-nowrap flex items-center gap-1">
			<span class="w-2 h-2 rounded-full inline-block" style:background={item.color}></span>
			<span class="font-semibold">{item.user}</span>
			{item.action}
		</span>
	{/each}
	{#if latest.length === 0}
		<!-- Right padding keeps the line clear of the FAB's column on phones. -->
		<span class="text-base-content/70 pr-20"><span class="pointer-coarse:hidden">No recent edits · Double-click the canvas to add a note</span><span class="hidden pointer-coarse:inline">No recent edits · Double-tap the canvas to add a note</span></span>
	{/if}
</div>
