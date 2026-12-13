<script>
	import { onMount } from 'svelte'
	import { status } from 'svelte-adapter-uws/client'
	import { beforeNavigate } from '$app/navigation'
	import { confirmation } from '$lib/confirm-destructive'

	let dialog

	function cancel() {
		$confirmation?.answer(false)
	}

	beforeNavigate(cancel)
	onMount(() => {
		// A replacement connection can represent another visitor. A hidden
		// tab may merely suspend its existing socket.
		let previous
		const unsubscribe = status.subscribe(next => {
			if (next === 'suspended' || next === previous) return
			// A failed attempt while already offline cannot change the
			// visitor. Reconfirm when leaving or joining a live session.
			if (previous === 'open' || next === 'open') cancel()
			previous = next
		})
		return () => { unsubscribe(); cancel() }
	})
	$effect(() => {
		if ($confirmation) dialog.showModal()
		else dialog.close()
	})
</script>

<dialog bind:this={dialog} class="modal" aria-labelledby="confirmation-message" oncancel={cancel}>
	{#if $confirmation}
		<div class="modal-box">
			<p id="confirmation-message" class="whitespace-pre-line" data-testid="confirmation-message">{$confirmation.message}</p>
			<div class="modal-action">
				<button type="button" class="btn btn-ghost min-h-11" onclick={cancel} data-testid="reset-cancel">Cancel</button>
				<button type="button" class="btn btn-error min-h-11" onclick={() => $confirmation?.answer(true)} data-testid="reset-confirm">{$confirmation.label}</button>
			</div>
		</div>
	{/if}
</dialog>
