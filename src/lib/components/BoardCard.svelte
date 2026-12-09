<!--
	BoardCard - a single board in the home page list.

	Shows the board title, a live presence badge ("X here") if
	anyone is currently on that board, and a countdown timer showing
	how long until the board expires from inactivity (1 hour TTL).

	The shared stress board shows its retention policy instead of a countdown.
-->
<script>
	import CountdownTimer from './CountdownTimer.svelte'
	import { boardTitle } from '$lib/board-title'

	let { board, count } = $props()
	const isProtected = $derived(board.slug === 'stress-me-out')
</script>

<!-- min-w-0 on the grid item too: a grid track's min-width:auto would
     otherwise size the card to the nowrap title's intrinsic width and
     the truncate below could never engage. -->
<a href="/board/{board.slug}" class="card bg-base-200 hover:bg-base-300 transition-colors min-w-0">
	<div class="card-body p-4 flex-row items-center justify-between">
		<!-- Titles are server-capped at 100 chars but may be one unbroken
		     token; without min-w-0 + truncate a single hostile title sets
		     the row's min-content width and widens the whole page. -->
		<span class="font-medium min-w-0 truncate" title={boardTitle(board)}>{boardTitle(board)}</span>
		<div class="flex items-center gap-2 shrink-0">
			{#if isProtected}
				<span class="badge badge-sm badge-ghost whitespace-nowrap" data-testid="shared-example-board">Shared example</span>
			{:else if board.last_activity}
				<CountdownTimer lastActivity={board.last_activity} />
			{/if}
			{#if count > 0}
				<!-- nowrap is load-bearing: a daisyUI badge has a fixed height,
				     so when a long title squeezed this row the label wrapped and
				     "here" rendered outside the pill. -->
				<span class="badge badge-sm badge-primary shrink-0 whitespace-nowrap">{count} here</span>
			{/if}
		</div>
	</div>
</a>
