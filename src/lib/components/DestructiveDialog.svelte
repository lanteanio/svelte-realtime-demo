<script>
	import { beforeNavigate } from '$app/navigation'
	import { confirmation } from '$lib/confirm-destructive'

	let dialog

	function cancel() {
		$confirmation?.answer(false)
	}

	beforeNavigate(cancel)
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
