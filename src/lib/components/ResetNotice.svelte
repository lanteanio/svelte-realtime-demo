<script>
	let { notice, action } = $props()
	let visible = $state(false)

	// A live announcement for current viewers only. A second reset from
	// the same alias starts another full reading interval.
	$effect(() => {
		visible = Boolean(notice)
		if (!notice) return
		const timer = setTimeout(() => { visible = false }, 15_000)
		return () => clearTimeout(timer)
	})
</script>

{#if visible && notice}
	<p class="text-sm font-medium mt-2" role="status" data-testid="reset-notice">
		{action} by <bdi>{notice.name}</bdi>.
	</p>
{/if}
