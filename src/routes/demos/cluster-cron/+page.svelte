<!--
	/demos/cluster-cron - Redis-backed leader election visualised live.

	Two prod servers, same Redis: one of them holds the cluster lease,
	the other waits. The 1Hz live.cron registered in $live/demos/cluster-cron
	is gated cluster-wide by configureCron({ leader }) so only the
	leader fires per second. The recent-tick log shows which instanceId
	owns the lease at any moment; if the leader's process exits, the lease
	expires within the renew window (10s) and a sibling takes over - the
	tick log seamlessly switches to the new instanceId.

	To exercise the takeover, run two prod servers on different ports
	pointing at the same Redis (see the panel below for the exact command).
-->
<script>
	import { status } from 'svelte-adapter-uws/client'
	import { clusterTicks, myClusterCronState } from '$live/demos/cluster-cron'

	let myInstanceId = $state('')
	let leaseKey = $state('')
	let isLeaderNow = $state(false)
	let stateUnavailable = $state(false)
	let tickCap = $state(30)

	let ticks = $state([])

	$effect(() => {
		const off = clusterTicks.subscribe((v) => { ticks = v ?? [] })
		return () => off()
	})

	$effect(() => {
		const connection = $status
		if (connection === 'suspended') return
		myInstanceId = ''
		leaseKey = ''
		isLeaderNow = false
		stateUnavailable = false
		if (connection !== 'open') return
		let current = true
		myClusterCronState().then(s => {
			if (!current) return
			myInstanceId = s?.instanceId ?? ''
			leaseKey = s?.leaseKey ?? ''
			isLeaderNow = !!s?.isLeader
			tickCap = s?.tickCap ?? 30
		}).catch(() => { if (current) stateUnavailable = true })
		return () => { current = false }
	})

	// Redis assigns the sequence when it stores the tick. Worker clocks
	// can disagree during a handover, so use timestamps only for display.
	const sortedTicks = $derived(
		[...ticks].sort((a, b) => (b?.seq ?? 0) - (a?.seq ?? 0))
	)

	const latestTick = $derived(sortedTicks[0] ?? null)

	const currentLeaderId = $derived(latestTick?.instanceId ?? null)

	// Leader status stays live: once ticks flow, whoever owns the newest tick
	// is the leader, so a takeover flips this badge for the rest of the
	// session instead of freezing the mount-time answer. The RPC snapshot
	// only covers the window before the first tick arrives.
	const selfIsLeader = $derived(
		currentLeaderId ? currentLeaderId === myInstanceId : isLeaderNow
	)

	const seenInstanceIds = $derived.by(() => {
		const seen = new Set()
		for (const t of ticks) if (t?.instanceId) seen.add(t.instanceId)
		if (myInstanceId) seen.add(myInstanceId)
		return [...seen]
	})

	function fmtTime(ts) {
		if (!ts) return ''
		const d = new Date(ts)
		if (Number.isNaN(d.getTime())) return ''
		// The tick log's time column is laid out for eight characters. A bare
		// toLocaleTimeString() is 8 chars in 24h locales but "9:56:31 PM" in
		// 12-hour ones; forcing two-digit h23 fields keeps the visitor's
		// separator while giving every locale the same eight, so the column
		// has one width wherever the page is read.
		return d.toLocaleTimeString(undefined, {
			hourCycle: 'h23',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit'
		})
	}

	function shortId(id) {
		if (typeof id !== 'string' || id.length === 0) return ''
		return id.length <= 10 ? id : id.slice(0, 8) + '...'
	}
</script>

<div class="max-w-5xl mx-auto p-8 space-y-4">
	<header>

		<h1 class="page-title mt-2">Cluster cron: one leader, one tick</h1>
		<p class="text-sm text-muted mt-1">
			Redis-backed leader election visualised. <code>createLeader</code> elects exactly one worker
			across the cluster; <code>configureCron(&#123; leader &#125;)</code> gates every cron tick
			on the lease so a 1Hz <code>live.cron</code> fires once per second cluster-wide instead of
			once per worker.
		</p>
	</header>

	<div class="card bg-base-200" data-testid="cluster-cron-self-panel">
		<div class="card-body py-3 space-y-2">
			<div class="flex flex-wrap gap-3 items-baseline justify-between">
				<div>
					<div class="text-xs text-muted">This instance</div>
					<div class="font-mono text-sm" data-testid="self-instance-id">{myInstanceId || (stateUnavailable ? 'Unavailable' : '...')}</div>
				</div>
				<div>
					<div class="text-xs text-muted">Lease key</div>
					<!-- Quoted so the key's literal value reads as data, not as a
					     third "leader" status field next to the badge and the
					     "Current cron leader" cell. -->
					<div class="font-mono text-xs text-muted" data-testid="lease-key">{leaseKey ? `'${leaseKey}'` : '...'}</div>
				</div>
				<div>
					<div class="text-xs text-muted">Leader status</div>
					<div data-testid="self-leader-status">
						{#if !myInstanceId}
							<span class="badge badge-ghost">{stateUnavailable ? 'unknown' : 'pending'}</span>
						{:else if selfIsLeader}
							<span class="badge badge-primary" data-testid="self-leader-badge">leader</span>
						{:else}
							<span class="badge badge-ghost">follower</span>
						{/if}
					</div>
				</div>
				<div>
					<div class="text-xs text-muted">Current cron leader</div>
					<div class="flex items-center gap-2">
						<span class="font-mono text-sm" data-testid="current-leader-id">{currentLeaderId ? shortId(currentLeaderId) : '...'}</span>
						{#if currentLeaderId && currentLeaderId === myInstanceId}
							<span class="badge badge-xs badge-primary" data-testid="current-leader-self">this instance</span>
						{/if}
					</div>
				</div>
			</div>
		</div>
	</div>

	<div class="grid grid-cols-1 @5xl:grid-cols-3 gap-4">
		<div class="card bg-base-100 border border-base-300 @5xl:col-span-2" data-testid="cluster-cron-ticks">
			<div class="card-body py-3 space-y-2">
				<div class="flex justify-between items-baseline">
					<h2 class="section-title card-title">Recent ticks (newest first)</h2>
					<span class="text-xs text-muted">cap {tickCap}</span>
				</div>
				{#if sortedTicks.length === 0}
					<p class="text-muted text-xs py-3" data-testid="cluster-cron-ticks-empty">
						Waiting for the first cron tick...
					</p>
				{:else}
					<!-- Ownership is encoded once by the badge hue; saying it again in
					     words on every row repeated one bit thirty times and was the
					     exact label that clipped at 320px. The mapping is stated once
					     in the legend below instead. -->
					<p class="text-xs text-muted" data-testid="tick-legend">Highlighted badge = this instance.</p>
					<!-- The log is one grid and every row a subgrid of it, so the
					     columns are tracks sized by what they hold instead of fixed
					     widths squeezed until the row fits. The sequence number is a
					     counter that never resets, so its track grows with it, and
					     the badge is set in the system font, whose width the page
					     does not choose. Below the 28rem rung the badge takes the
					     row's second line: a phone column is too narrow for an
					     eight-digit sequence, the time and the badge side by side in
					     a wide font, and each line on its own fits with room to
					     spare. From that rung up the three share a line, with the
					     first two tracks no narrower than 3rem and 5rem so short
					     values keep their columns. -->
					<ul class="grid grid-cols-[auto_1fr] @md:grid-cols-[minmax(3rem,auto)_minmax(5rem,auto)_1fr] gap-x-2 gap-y-1 max-h-96 overflow-y-auto pr-1" data-testid="cluster-cron-ticks-list">
						{#each sortedTicks as tick (tick.id)}
							<li
								class="grid grid-cols-subgrid col-span-2 @md:col-span-3 items-center gap-y-1 text-xs border-b border-base-200 last:border-0 pb-1"
								data-testid="cluster-cron-tick-row"
								data-instance-id={tick.instanceId ?? ''}
							>
								<span class="font-mono tabular-nums whitespace-nowrap text-muted text-right" data-testid="tick-seq">#{tick.seq ?? ''}</span>
								<span class="font-mono tabular-nums whitespace-nowrap text-muted" data-testid="tick-time">{fmtTime(tick.ts)}</span>
								<span class="badge badge-sm col-span-2 @md:col-span-1" class:badge-primary={tick.instanceId === myInstanceId} class:badge-ghost={tick.instanceId !== myInstanceId} data-testid="tick-instance-id">
									{shortId(tick.instanceId)}
								</span>
							</li>
						{/each}
					</ul>
				{/if}
			</div>
		</div>

		<div class="card bg-base-100 border border-base-300" data-testid="cluster-cron-instances">
			<div class="card-body py-3 space-y-2">
				<h2 class="section-title card-title">Instances seen in the tick log</h2>
				{#if seenInstanceIds.length === 0}
					<p class="text-muted text-xs">Waiting...</p>
				{:else}
					<ul class="space-y-1" data-testid="cluster-cron-instances-list">
						{#each seenInstanceIds as id (id)}
							<li class="flex items-center gap-2 text-xs" data-testid="cluster-cron-instance-row">
								<span class="font-mono flex-1 truncate">{shortId(id)}</span>
								{#if id === currentLeaderId}
									<span class="badge badge-xs badge-primary" data-testid="instance-leader-badge">leader</span>
								{:else if id === myInstanceId}
									<span class="badge badge-xs badge-ghost">self</span>
								{:else}
									<span class="badge badge-xs badge-outline">past leader</span>
								{/if}
							</li>
						{/each}
					</ul>
				{/if}
				<!-- This list is derived from tick authors plus the replica serving
				     this page - it cannot be a roster, because only the leader ever
				     writes a tick and that restraint is the demo's whole point. The
				     caption keeps a healthy N-replica deploy from reading as N-2
				     dead ones. -->
				<p class="text-xs text-muted" data-testid="cluster-cron-instances-note">
					Only the current leader writes ticks, so replicas that correctly
					stay silent never appear here. However many replicas a deploy
					runs, this list shows the leader, you, and any past leaders -
					it is not a roster of every instance.
				</p>
			</div>
		</div>
	</div>

	<div class="card bg-base-100 border border-base-300" data-testid="cluster-cron-usage">
		<div class="card-body py-3 space-y-2 text-xs">
			<h2 class="section-title card-title">The wiring</h2>
			<pre class="bg-base-300 p-2 rounded text-xs overflow-x-auto"><code>import &#123; createLeader &#125; from 'svelte-adapter-uws-extensions/redis/leader'
import &#123; live, configureCron &#125; from 'svelte-realtime/server'

const leader = createLeader(redis)
configureCron(&#123; leader: () => leader.isLeader() &#125;)

live.cron('* * * * * *', topic, async (ctx) => &#123;
  // fires once per second on the elected leader, cluster-wide
&#125;)</code></pre>
			<p class="text-muted leading-snug">
				That is the whole surface: one lease, one gate, and every <code>live.cron</code> in the
				app becomes a cluster singleton. This page's tick handler is registered exactly this way.
			</p>
		</div>
	</div>

	<!-- A recipe, not a warning: base-toned so the live tick log stays the
	     strongest center on the page. -->
	<div class="card bg-base-200 border border-base-300" data-testid="cluster-cron-instructions">
		<div class="card-body py-3 space-y-2 text-xs">
			<h2 class="section-title card-title">Watch the leader</h2>
			<p class="text-muted leading-snug">
				Open this page in two tabs and compare the latest tick's author. Both tabs see the same author,
				even when they connect to different replicas. When the leader's lease expires, a surviving replica
				can take over and the next ticks show its instance ID.
			</p>
			<p class="text-muted leading-snug">
				The <code>/metrics</code> endpoint exposes <code>leader_acquired_total</code>,
				<code>leader_renewals_total</code>, <code>leader_lost_total</code>, and
				<code>svelte_realtime_cron_total&#123;status&#125;</code>. Scrape both servers during the
				takeover window and the counters tell the same story the page shows.
			</p>
			<p class="text-sm leading-snug">
				For durable work on the same lease, see
				<a href="/demos/jobs" class="link" data-testid="jobs-pointer">the durable jobs demo</a>.
			</p>
		</div>
	</div>

	<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2">
		<p>
			Mechanism: <code>SET &lt;key&gt; &lt;instanceId&gt; NX PX &lt;leaseMs&gt;</code> to acquire,
			Lua-atomic compare-and-pexpire to renew, Lua-atomic compare-and-delete to release. The
			compare-on-mutate guard means a stale renewal from a worker that already lost leadership cannot
			extend somebody else's lease.
		</p>
		<p>
			Failure model: fail-closed. A renewal that throws (Redis disconnect, breaker open, network
			partition) drops <code>_isLeader</code> to false and the cron tick skips with a
			<code>cron&#123;status:'not-leader'&#125;</code> metric increment until the next renew succeeds.
			Across the cluster a partitioned Redis means the lease expires server-side and no worker holds
			leadership until the partition heals - jobs miss ticks rather than double-fire.
		</p>
		<p>
			GC pause caveat: a long stop-the-world pause on the leader can cause brief overlap with a
			freshly-elected successor. Recommend job idempotency at the consumer; this primitive does not
			provide fencing tokens (consumer sinks for cron-style work rarely have the machinery to consume
			them anyway). For the durable-task case, see <a href="/demos/jobs" class="link">/demos/jobs</a>.
		</p>
	</aside>
</div>
