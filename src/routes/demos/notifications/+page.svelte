<!--
	/demos/notifications - live.push request/reply + cluster registry
	+ 6-field live.cron scheduler.

	Open this page in two tabs (separate identities). In tab A: pick the
	other user, type a message, hit Send. Tab B sees a card pop up with
	"Got it" / "Dismiss" buttons. Click one; tab A's send-result banner
	fills in with what tab B chose.

	With "schedule N seconds" set, the message lands in a queue that the
	server-side `live.cron('* * * * * *', ...)` tick drains every second.
	Cancel removes a pending entry before it fires.

	Three primitives in one page: live.push (request/reply), the
	extensions cluster connection registry (hidden but wired), and a
	6-field live.cron expression.
-->
<script>
	import { onMount, onDestroy } from 'svelte'
	import { recipients as globalPresence } from '$lib/gallery-streams'
	import { onPush } from 'svelte-realtime/client'
	import { useVisitorIdentity } from '$lib/visitor-identity'
	import {
		sendNotification,
		cancelScheduled,
		scheduledNotifications,
		recentActivity
	} from '$live/demos/notifications'

	const visitor = useVisitorIdentity()
	const me = $derived(visitor.current)

	const rosterStatus = globalPresence.status
	const rosterReady = $derived($globalPresence?.some(u => u.id === me?.id) && $rosterStatus === 'connected' && visitor.confirmed)
	const recipients = $derived(rosterReady ? $globalPresence.filter(u => u.id !== me.id) : [])

	let selectedRecipientId = $state('')
	let text = $state('')
	let scheduleSec = $state(0)

	function stepSchedule(delta) {
		scheduleSec = Math.min(30, Math.max(0, scheduleSec + delta))
	}
	let busy = $state(false)
	let busyStart = $state(0)
	let pendingReplyFrom = $state('')
	let outcome = $state(null) // { kind: 'delivered'|'dismissed'|'timeout'|'offline'|'error'|'scheduled', detail?: string }

	// Auto-pick the first recipient when the list changes and current pick is gone.
	$effect(() => {
		if (recipients.length === 0) {
			selectedRecipientId = ''
			return
		}
		if (!recipients.find((u) => u.id === selectedRecipientId)) {
			selectedRecipientId = recipients[0].id
		}
	})

	// --- Inbox: incoming pushes waiting for the user to ack ---
	// Server push timeout is 8s (notifications.js PUSH_TIMEOUT_MS); mark
	// unanswered cards expired shortly after so timed-out cards keep showing
	// in the inbox while disabling the stale "Got it" ack button.
	const CARD_EXPIRY_MS = 8500
	/** @type {{ id: string, fromUserName: string, fromUserColor: string, text: string, sentAt: number, expired: boolean, resolve: (v: any) => void, timer: ReturnType<typeof setTimeout> }[]} */
	let incoming = $state([])

	let unregisterPush = null
	onMount(() => {
		unregisterPush = onPush('demos:notification', (data) => {
			return new Promise((resolve) => {
				const timer = setTimeout(() => {
					incoming = incoming.map((c) => (c.id === data.id ? { ...c, expired: true } : c))
				}, CARD_EXPIRY_MS)
				const card = {
					id: data.id,
					fromUserName: data.fromUserName,
					fromUserColor: data.fromUserColor,
					text: data.text,
					sentAt: data.sentAt,
					expired: false,
					resolve,
					timer
				}
				incoming = [...incoming, card]
			})
		})
	})
	onDestroy(() => {
		unregisterPush?.()
		for (const card of incoming) clearTimeout(card.timer)
	})

	function ackIncoming(cardId, ack) {
		const card = incoming.find((c) => c.id === cardId)
		if (!card) return
		clearTimeout(card.timer)
		if (!card.expired) card.resolve({ ack })
		incoming = incoming.filter((c) => c.id !== cardId)
	}

	// --- Scheduled queue + activity log ---
	let scheduledList = $state([])
	let activityList = $state([])

	$effect(() => {
		const off = scheduledNotifications.subscribe((v) => {
			scheduledList = (v ?? []).slice().sort((a, b) => a.fireAt - b.fireAt)
		})
		return () => off()
	})

	$effect(() => {
		const off = recentActivity.subscribe((v) => {
			activityList = (v ?? []).slice().sort((a, b) => b.ts - a.ts)
		})
		return () => off()
	})

	// --- Send action ---
	async function handleSend() {
		if (busy) return
		const recipient = recipients.find((u) => u.id === selectedRecipientId)
		if (!recipient) {
			outcome = { kind: 'error', detail: 'no recipient selected' }
			return
		}
		const draft = text
		const trimmed = draft.trim()
		if (!trimmed) return
		const delay = scheduleSec
		busy = true
		busyStart = Date.now()
		nowMs = busyStart
		pendingReplyFrom = delay === 0 ? recipient.name : ''
		text = ''
		outcome = null
		try {
			const result = await sendNotification({
				recipientId: recipient.id,
				recipientName: recipient.name,
				text: trimmed,
				scheduleSec: delay
			})
			if (result?.scheduled) {
				outcome = { kind: 'scheduled', detail: `fires in ${delay}s` }
			} else if (result?.ok) {
				const dismissed = result.ack === 'dismiss'
				outcome = { kind: dismissed ? 'dismissed' : 'delivered', detail: `${recipient.name} replied "${dismissed ? 'Dismiss' : 'Got it'}"` }
			} else {
				outcome = { kind: result?.kind ?? 'error', detail: result?.error ?? 'unknown' }
				if (text === '') text = draft
			}
		} catch (err) {
			outcome = { kind: 'error', detail: err?.message || err?.code || String(err) }
			if (text === '') text = draft
		} finally {
			busy = false
			pendingReplyFrom = ''
		}
	}

	async function handleCancel(id) {
		try {
			await cancelScheduled(id)
		} catch (err) {
			outcome = { kind: 'error', detail: `cancel failed: ${err?.message ?? err}` }
		}
	}

	// --- Live "fires in Ns" countdown for scheduled entries ---
	let nowMs = $state(Date.now())
	const clockIntervalMs = $derived(
		scheduledList.length > 0 || pendingReplyFrom ? 250 :
		activityList.length > 0 || incoming.length > 0 ? 1000 :
		0
	)
	$effect(() => {
		if (!clockIntervalMs) return
		nowMs = Date.now()
		const timer = setInterval(() => { nowMs = Date.now() }, clockIntervalMs)
		return () => clearInterval(timer)
	})

	function secondsUntil(fireAt) {
		const ms = Math.max(0, fireAt - nowMs)
		return Math.ceil(ms / 1000)
	}

	function timeAgo(ts) {
		const sec = Math.max(0, Math.round((nowMs - ts) / 1000))
		if (sec < 5) return 'just now'
		if (sec < 60) return `${sec}s ago`
		const min = Math.floor(sec / 60)
		return `${min}m ago`
	}

	function activityLabel(kind) {
		switch (kind) {
			case 'delivered': return 'delivered'
			case 'dismissed': return 'dismissed'
			case 'scheduled': return 'scheduled'
			case 'fired':     return 'fired'
			case 'cancelled': return 'cancelled'
			case 'timeout':   return 'timed out'
			case 'offline':   return 'offline'
			case 'error':     return 'error'
			default:          return kind
		}
	}

	function activityClass(kind) {
		switch (kind) {
			case 'delivered': return 'badge-success'
			case 'dismissed': return 'badge-warning'
			case 'scheduled': return 'badge-info'
			case 'fired':     return 'badge-info'
			case 'cancelled': return 'badge-ghost'
			case 'timeout':   return 'badge-warning'
			case 'offline':   return 'badge-error'
			case 'error':     return 'badge-error'
			default:          return 'badge-ghost'
		}
	}

	function outcomeClass(kind) {
		switch (kind) {
			case 'delivered': return 'alert-success'
			case 'scheduled': return 'alert-info'
			case 'dismissed': return 'alert-warning'
			case 'offline':   return 'alert-error'
			case 'timeout':   return 'alert-warning'
			default:          return 'alert-error'
		}
	}
</script>

<div class="max-w-3xl mx-auto p-8 space-y-4">
	<header>

		<h1 class="page-title mt-2">Notifications: push, reply, schedule</h1>
		<p class="text-sm text-muted mt-1">
			Open this page in two browsers, pick the other user as recipient,
			send a message. Their tab pops a card; the value they click comes
			back as your <code>live.push</code> reply. Or schedule it 3 seconds
			out and watch the 6-field <code>live.cron</code> tick drain it.
		</p>
		{#if visitor.confirmed && me}
			<p class="text-xs text-muted mt-1">
				Sending as
				<span class="inline-block w-2 h-2 rounded-full align-middle" style:background={me.color}></span>
				<strong>{me.name}</strong>
				<span class="font-mono" data-testid="my-id" data-user-id={me.id}>({me.id.slice(0, 8)})</span>
			</p>
		{/if}
	</header>

	<!-- Inbox: incoming cards -->
	<section class="card bg-base-100 border border-base-300" data-testid="inbox-section">
		<div class="card-body py-3 space-y-2">
			<h2 class="section-title card-title">Incoming ({incoming.length})</h2>
			{#if incoming.length === 0}
				<p class="text-muted text-sm" data-testid="inbox-empty">
					Nothing yet. When someone pushes you a notification, the card appears here with reply buttons.
				</p>
			{:else}
				<ul class="space-y-2" data-testid="inbox-list">
					{#each incoming as card (card.id)}
						<li class="alert alert-info" data-testid="inbox-card">
							<div class="flex-1">
								<div class="text-xs">
									<span class="inline-block w-2 h-2 rounded-full align-middle" style:background={card.fromUserColor}></span>
									<strong data-testid="inbox-card-from">{card.fromUserName}</strong>
									<span> · {timeAgo(card.sentAt)}</span>
								</div>
								<div class="text-sm" data-testid="inbox-card-text">{card.text}</div>
							</div>
							<div class="flex gap-2 items-center">
								{#if card.expired}
									<span class="badge badge-warning badge-sm" data-testid="inbox-card-expired">Expired</span>
								{/if}
								<button class="btn btn-sm btn-success" disabled={card.expired} onclick={() => ackIncoming(card.id, 'ok')} data-testid="inbox-ack-ok">
									Got it
								</button>
								<button class="btn btn-sm btn-ghost" onclick={() => ackIncoming(card.id, 'dismiss')} data-testid="inbox-ack-dismiss">
									Dismiss
								</button>
							</div>
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	</section>

	<!-- Send form -->
	<section class="card bg-base-200">
		<div class="card-body py-3 space-y-3">
			<h2 class="section-title card-title">Send a notification</h2>
			<div class="flex flex-wrap gap-2 items-end">
				<label class="flex flex-col gap-1 flex-1 min-w-[14rem]">
					<span class="text-muted text-xs">Recipient</span>
					<select
						class="select select-bordered select-sm"
						bind:value={selectedRecipientId}
						disabled={recipients.length === 0}
						data-status={$rosterStatus}
						data-testid="recipient-select"
					>
						{#if !rosterReady}
							<option value="">{$rosterStatus === 'error' ? 'Recipient list unavailable' : 'Loading recipients...'}</option>
						{:else if recipients.length === 0}
							<option value="">No other users online</option>
						{:else}
							{#each recipients as user (user.id)}
								<option value={user.id} data-testid="recipient-option-{user.id}">{user.name}</option>
							{/each}
						{/if}
					</select>
				</label>
				<div class="flex flex-col gap-1 flex-1 min-w-[10rem]">
					<label for="schedule-range" class="text-muted text-xs">Schedule ({scheduleSec}s of 30s max)</label>
					<!-- Compact dress on fine pointers, 44px floor where taps land.
					     ~10px per stop is untappable; steppers give exact-second control on coarse pointers. -->
					<div class="flex items-center gap-2">
						<button
							type="button"
							class="btn btn-outline btn-sm hidden pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11"
							aria-label="Decrease schedule by one second"
							disabled={scheduleSec <= 0}
							onclick={() => stepSchedule(-1)}
							data-testid="schedule-dec"
						>-</button>
						<input
							id="schedule-range"
							type="range"
							class="range range-sm flex-1 pointer-coarse:range-lg pointer-coarse:min-h-11"
							min="0" max="30" step="1"
							bind:value={scheduleSec}
							data-testid="schedule-input"
						/>
						<button
							type="button"
							class="btn btn-outline btn-sm hidden pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11"
							aria-label="Increase schedule by one second"
							disabled={scheduleSec >= 30}
							onclick={() => stepSchedule(1)}
							data-testid="schedule-inc"
						>+</button>
					</div>
				</div>
			</div>
			<form onsubmit={(e) => { e.preventDefault(); handleSend() }} class="flex gap-2 items-end">
				<label class="flex flex-col gap-1 flex-1">
					<span class="text-muted text-xs">Message</span>
					<input
						class="input input-bordered input-sm w-full pointer-coarse:min-h-11"
						bind:value={text}
						placeholder="Your message..."
						maxlength="200"
						data-testid="text-input"
					/>
				</label>
				<button
					type="submit"
					class="btn btn-sm btn-primary pointer-coarse:min-h-11 pointer-coarse:min-w-11"
					disabled={busy || recipients.length === 0 || !text.trim()}
					data-testid="send-button"
				>
					{busy ? 'Sending...' : (scheduleSec > 0 ? `Schedule (${scheduleSec}s)` : 'Send')}
				</button>
			</form>
			{#if pendingReplyFrom}
				<!-- An up-to-8s silent wait reads as a hang; the reply window
				     counts itself down instead. -->
				<p class="text-xs text-muted" data-testid="push-wait">
					waiting for {pendingReplyFrom}
					to reply... ({Math.max(0, 8 - Math.floor((nowMs - busyStart) / 1000))}s left)
				</p>
			{/if}
			{#if outcome}
				<div class="alert {outcomeClass(outcome.kind)} py-2" data-testid="outcome">
					<span class="text-sm">
						<strong data-testid="outcome-kind">{activityLabel(outcome.kind)}</strong>
						{#if outcome.detail} - {outcome.detail}{/if}
					</span>
				</div>
			{/if}
		</div>
	</section>

	<!-- Scheduled queue -->
	<section class="card bg-base-100 border border-base-300">
		<div class="card-body py-3 space-y-2">
			<h2 class="section-title card-title">Scheduled ({scheduledList.length})</h2>
			{#if scheduledList.length === 0}
				<p class="text-muted text-sm" data-testid="scheduled-empty">
					Nothing pending. Set a schedule above to enqueue a notification.
				</p>
			{:else}
				<ul class="space-y-1 text-sm" data-testid="scheduled-list">
					{#each scheduledList as entry (entry.id)}
						<li class="flex items-center gap-2" data-testid="scheduled-item">
							<span class="badge badge-info badge-sm">in {secondsUntil(entry.fireAt)}s</span>
							<span class="text-muted">{entry.fromUserName} &rarr; {entry.toUserName}:</span>
							<span class="flex-1 truncate">{entry.text}</span>
							<button
								class="btn btn-outline btn-sm pointer-coarse:min-h-11 pointer-coarse:min-w-11"
								onclick={() => handleCancel(entry.id)}
								data-testid="scheduled-cancel-{entry.id}"
							>
								Cancel
							</button>
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	</section>

	<!-- Activity log -->
	<section class="card bg-base-100 border border-base-300">
		<div class="card-body py-3 space-y-2">
			<h2 class="section-title card-title">Recent activity ({activityList.length})</h2>
			<p class="text-xs text-muted" data-testid="activity-wiring-note">
				A fired entry records the scheduler claiming a due notification. A later outcome shows whether the recipient replied.
				Each entry names the worker that handled that step, and marks how
				the push reached its recipient. Those are two different pieces of
				cluster machinery. Differing worker ids on a schedule and its
				fire mean the cluster-shared queue and the leader-gated cron did
				their job: one instance enqueued it, another drained it. The
				connection registry is not involved in that - its job is
				reaching a recipient's socket wherever it happens to be
				connected, and the badge is what reports it: <em>relayed via
				cluster</em> when the recipient was on another instance,
				<em>same instance</em> when no hop was needed. (One local
				instance shows one worker id and no relays.)
			</p>
			{#if activityList.length === 0}
				<p class="text-muted text-sm" data-testid="activity-empty">Nothing yet.</p>
			{:else}
				<ul class="space-y-1 text-xs font-mono" data-testid="activity-list">
					{#each activityList as evt (evt.id)}
						<li class="flex items-center gap-2" data-testid="activity-item">
							<span class="text-muted w-12">{timeAgo(evt.ts)}</span>
							<span class="badge badge-sm {activityClass(evt.kind)}" data-testid="activity-kind">{activityLabel(evt.kind)}</span>
							{#if evt.instance}
								<span class="text-muted" data-testid="activity-instance" title="worker that handled this step">on {evt.instance}</span>
							{/if}
							<!-- The hop itself, not just the worker that handled the
							     send. Two ids differing tells you a schedule and its
							     fire were handled by different workers; only this
							     says whether the PUSH crossed instances, which is
							     the registry's actual job. -->
							{#if evt.via === 'cluster'}
								<span
									class="badge badge-sm badge-outline badge-accent"
									data-testid="activity-via"
									data-via="cluster"
									title="the recipient was connected to another instance, so this push went through the cluster connection registry"
								>relayed via cluster{#if evt.toInstance}&nbsp;&rarr; {evt.toInstance}{/if}</span>
							{:else if evt.via === 'local'}
								<span
									class="badge badge-sm badge-ghost"
									data-testid="activity-via"
									data-via="local"
									title="the recipient was connected to this same instance, so no cluster hop was needed"
								>same instance</span>
							{/if}
							<span class="text-muted truncate flex-1">
								{evt.fromUserName} &rarr; {evt.toUserName}: {evt.text}
							</span>
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	</section>

	<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2">
		<p>
			Server: <code>sendNotification</code> calls
			<code>live.push(&#123; userId &#125;, 'demos:notification', &#123;...&#125;,
			&#123; timeoutMs: 8000 &#125;)</code>. The reply value (the recipient's
			button click) becomes the RPC return. NOT_FOUND means neither this
			instance's local push registry nor the cluster connection registry
			has an entry for that user; timeout means they were online but
			didn't reply within 8 seconds.
		</p>
		<p>
			Client: <code>onPush('demos:notification', handler)</code> registers
			one handler at mount. Each push opens an unresolved Promise; the
			user's Got it / Dismiss click resolves it with
			<code>&#123; ack &#125;</code> and the value travels back to the
			sender.
		</p>
		<p>
			Scheduler: a single <code>live.cron('* * * * * *', ...)</code> tick
			drains the in-memory queue every second (6-field cron
			schedule). Pushes inside the tick are fire-and-forget so a slow
			recipient can't block the next tick; per-push outcomes land in the
			activity stream when they resolve.
		</p>
	</aside>
</div>
