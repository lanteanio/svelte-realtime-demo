<!--
	/demos/checkout - idempotency demo.

	Two buttons:
	- "Place Order" generates a fresh idempotencyKey per click.
	  Each click is a different intent; counter increments.
	- "Retry x5 (same key)" fires 5 RPCs in rapid succession with
	  the SAME idempotencyKey. Only the FIRST increments the counter;
	  the other four return the cached result. Watch the network tab:
	  5 requests, 1 effect.

	The history list shows each RPC's intent UUID and the count it
	returned, so you can see retries hit the same value.
-->
<script>
	import ResetNotice from '$lib/components/ResetNotice.svelte'
	import { resetNotice, count, placeOrder, reset } from '$live/demos/checkout'
	import { confirmDestructive } from '$lib/confirm-destructive'
	import { retryFive } from '$lib/retry-five'
	import { degradation } from 'svelte-realtime/client'
	import { orderRpc, resetRpc, unavailable } from '$lib/service-notice'
	import { retryRefusedStream } from '$lib/refusal-retry'
	import { useVisitorIdentity } from '$lib/visitor-identity'

	const visitor = useVisitorIdentity()
	const total = retryRefusedStream(count)
	const totalStatus = total.status
	// Reading the value starts the subscription. The status alone does not.
	const totalReady = $derived($total !== undefined && $totalStatus === 'connected' && visitor.confirmed)
	const ordersPaused = $derived(!visitor.confirmed || unavailable($degradation, orderRpc))
	const resetPaused = $derived(!visitor.confirmed || unavailable($degradation, resetRpc))
	const reason = $derived(!visitor.confirmed ? 'checkout-connection' : 'checkout-pause service-notice')

	let history = $state([])
	let pending = $state('')
	const busy = $derived(pending !== '')
	let warning = $state('')

	async function fireOne() {
		if (busy || ordersPaused) return
		pending = 'order'
		warning = ''
		try {
			const idempotencyKey = crypto.randomUUID()
			const r = await placeOrder.with({ idempotencyKey })()
			history = [{ key: idempotencyKey, count: r.count, label: 'fresh' }, ...history].slice(0, 12)
		} catch {
			warning = 'Order unconfirmed. Check the shared count before placing a new order.'
		} finally {
			pending = ''
		}
	}

	// Each reply adds its own row while the button shows progress.
	let settled = $state(0)

	async function fireFive() {
		if (busy || ordersPaused) return
		pending = 'retry'
		settled = 0
		warning = ''
		try {
			const idempotencyKey = crypto.randomUUID()
			const replies = await retryFive(placeOrder.with({ idempotencyKey }), (r, i) => {
				history = [{
					key: idempotencyKey,
					count: r.count,
					label: i === 0 ? 'first request' : `retry ${i}`
				}, ...history].slice(0, 12)
			}, () => { settled++ })
			const failures = replies.filter(reply => reply.status === 'rejected').length
			if (failures) warning = `${failures} of 5 requests failed. Check the shared count before placing a new order.`
		} finally {
			pending = ''
		}
	}

	async function handleReset() {
		if (busy || resetPaused) return
		if (!await confirmDestructive('Reset the checkout counter and history?')) return
		if (busy || resetPaused) return
		pending = 'reset'
		warning = ''
		try {
			await reset()
			history = []
		} catch {
			warning = 'Reset unconfirmed. Check the shared count before trying again.'
		} finally {
			pending = ''
		}
	}
</script>

<div class="max-w-2xl mx-auto p-8 space-y-6">
	<header>

		<h1 class="page-title mt-2">Idempotency under a retry storm</h1>
		<p class="text-sm text-muted mt-1">
			Click "Retry x5 (same key)" to fire five rapid RPCs with the same
			idempotencyKey. Only the first runs the handler; the other four
			return the cached result. One intent, one effect.
		</p>
		<!-- The page used to promise "under double-click" and then absorb a
		     real double-click in a disabled button, so what a visitor could
		     actually perform was defended by the UI rather than by the
		     primitive. Naming the lockout is the honest system image: the
		     button below is the demonstration, and the disabling is not the
		     guarantee. -->
		<p class="text-sm text-muted mt-1" data-testid="checkout-lockout-note">
			Both buttons disable while a call is in flight, so a literal
			double-click is stopped by the page before it reaches the server -
			that is UI lockout, not idempotency. The burst above is the honest
			demonstration: five real overlapping RPCs the client never
			suppressed, deduped by their shared key on the server.
		</p>
		<ResetNotice notice={$resetNotice} action="Checkout counter reset" />
	</header>

	<div class="card bg-base-200 shadow">
		<div class="card-body items-center text-center py-10">
			<div class="text-sm text-muted">Total orders placed across the shared demo</div>
			<div class="font-bold tabular-nums" class:text-7xl={totalReady} data-testid="checkout-count" data-hydrated={totalReady}>{totalReady ? $total : 'Unavailable'}</div>
		</div>
	</div>

	<!-- Retry leads, in position and in weight. The copy above instructs this
	     button, and it is the one that shows the page's whole point (five RPCs,
	     one effect) - but it used to sit second in a warning style beside a
	     primary Place Order, so the click magnet was the control case, which
	     increments the counter and demonstrates nothing about idempotency. A
	     visitor could click, get feedback, and leave having seen none of it. -->
	{#if !visitor.confirmed}
		<p class="text-center" id="checkout-connection" data-testid="checkout-connection">
			Checkout is paused until the server confirms your connection.
		</p>
	{:else if ordersPaused || resetPaused}
		<p class="text-center" id="checkout-pause">
			{ordersPaused && resetPaused ? 'Checkout is paused.' : ordersPaused ? 'Ordering is paused.' : 'Reset is paused.'}
		</p>
	{/if}
	<div class="flex flex-wrap gap-3 justify-center">
		<button class="btn btn-primary aria-disabled:opacity-60" onclick={fireFive} disabled={busy} data-testid="checkout-retry"
			aria-disabled={ordersPaused || undefined} aria-describedby={ordersPaused ? reason : undefined}>
			{pending === 'retry' ? `Retry x5 (${settled}/5 settled)` : 'Retry x5 (same key)'}
		</button>
		<button class="btn btn-outline aria-disabled:opacity-60" onclick={fireOne} disabled={busy} data-testid="checkout-place"
			aria-disabled={ordersPaused || undefined} aria-describedby={ordersPaused ? reason : undefined}>
			Place Order
		</button>
		<button class="btn btn-outline btn-error aria-disabled:opacity-60" onclick={handleReset} disabled={busy} data-testid="checkout-reset"
			aria-disabled={resetPaused || undefined} aria-describedby={resetPaused ? reason : undefined}>Reset</button>
	</div>

	{#if warning}
		<p class="text-warning" role="alert">{warning}</p>
	{/if}

	{#if history.length > 0}
		<div class="card bg-base-100 border border-base-300">
			<div class="card-body py-4">
				<h2 class="section-title card-title">RPC history (newest first)</h2>
				<ul class="text-xs space-y-1 font-mono" data-testid="checkout-history">
					<!-- Keyed on content alone. The index used to be part of the key,
				     so every prepend re-keyed every existing row and the whole
				     list was destroyed and rebuilt on each burst - which is the
				     opposite of what a keyed each is for. The pair is already
				     unique within one list: a burst's five rows share one
				     idempotency key and carry distinct labels, and a fresh order
				     brings its own key. -->
				{#each history as entry (entry.key + entry.label)}
						<li class="flex justify-between gap-3" data-testid="checkout-history-row">
							<span class="text-muted truncate max-w-[18ch]" title={entry.key}>{entry.key.slice(0, 8)}...</span>
							<span class="text-muted" data-testid="checkout-history-label">{entry.label}</span>
							<span class="font-bold" data-testid="checkout-history-count">count = {entry.count}</span>
						</li>
					{/each}
				</ul>
			</div>
		</div>
	{/if}

	<aside class="demo-explainer text-sm text-muted leading-relaxed">
		Server: <code>placeOrder = live.idempotent(&#123; ttl: 60 &#125;, ...)</code>.
		Client: <code>placeOrder.with(&#123; idempotencyKey &#125;)()</code>.
		The wire envelope carries the key; identical keys within ttl return
		the cached result. See <a class="link" href="https://github.com/lanteanio/svelte-realtime-demo/blob/main/src/live/demos/checkout.js" target="_blank" rel="noopener noreferrer">checkout.js</a>.
	</aside>
</div>
