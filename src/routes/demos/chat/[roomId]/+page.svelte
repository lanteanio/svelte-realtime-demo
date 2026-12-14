<!--
	/demos/chat/[roomId] - room surface.

	Three things on one page:

	1. live.room() bundles the message list and presence list as two
	   sub-streams of one declaration: chat.data(roomId) and
	   chat.presence(roomId). One topic pair, two reactive accessors.

	2. live.idempotent({ ttl }) wraps sendMessage. The "Send" button
	   uses a fresh idempotencyKey per click; the "Retry x5" button
	   reuses one key across five rapid calls and posts ONE message.

	3. The wire-level subscribe denial for the `private` room
	   surfaces on the data stream's `.error` store with
	   `code: 'FORBIDDEN'`. We render a banner; messages never appear.
-->
<script>
	import { page } from '$app/state'
	import { labelColorOn } from '$lib/label-contrast'
	import { chat, sendMessage } from '$live/demos/chat'
	import { retryFive } from '$lib/retry-five'

	const roomId = $derived(page.params.roomId)

	let messages = $state([])
	let presence = $state([])
	let error = $state(null)
	// A send can be refused for the same reasons as the join (the room index
	// drops a room idle past its window, and the next send has to re-admit it).
	let sendError = $state(null)

	let draft = $state('')
	let sending = $state(false)
	let retryWarning = $state('')
	let lastSentKey = $state(null)

	const denied = $derived(error?.code === 'FORBIDDEN')
	// The server keeps a bounded number of rooms open and accepts only plain
	// room names; either refusal arrives on the join or on a send.
	const refusalCodes = ['FULL', 'CHAT_CHECKING', 'VALIDATION', 'UNAVAILABLE', 'UNAUTHENTICATED']
	const unavailable = $derived([error, sendError].find((e) => refusalCodes.includes(e?.code))?.code ?? null)
	const blocked = $derived(denied || refusalCodes.includes(error?.code) ||
		(unavailable !== null && unavailable !== 'FULL' && unavailable !== 'CHAT_CHECKING'))

	// Explicit .subscribe() in $effect: lets the same code handle a
	// reactive roomId (re-runs and cleans up on change) without relying
	// on Svelte's $store auto-subscribe to compose with $derived.
	$effect(() => {
		const data = chat.data(roomId)
		const pres = chat.presence(roomId)
		sendError = null
		retryWarning = ''
		const offMessages = data.subscribe((v) => { messages = v ?? [] })
		const offPresence = pres.subscribe((v) => { presence = v ?? [] })
		const offError = data.error.subscribe((v) => { error = v })
		return () => {
			offMessages()
			offPresence()
			offError()
		}
	})

	async function handleSend(e) {
		e?.preventDefault?.()
		if (sending || !draft.trim() || blocked) return
		retryWarning = ''
		sending = true
		const idempotencyKey = crypto.randomUUID()
		lastSentKey = idempotencyKey
		try {
			await sendMessage.with({ idempotencyKey })(roomId, draft)
			draft = ''
			sendError = null
		} catch (err) {
			if (refusalCodes.includes(err?.code)) sendError = err
			else retryWarning = err?.message ? `Could not send message: ${err.message}` : 'Could not send message.'
		} finally {
			sending = false
		}
	}

	async function handleRetryFive() {
		if (sending || !draft.trim() || blocked) return
		sending = true
		retryWarning = ''
		const idempotencyKey = crypto.randomUUID()
		lastSentKey = idempotencyKey
		try {
			const text = draft
			const room = roomId
			const send = sendMessage.with({ idempotencyKey })
			const replies = await retryFive(() => send(room, text))
			if (roomId !== room) return
			const failed = replies.filter(reply => reply.status === 'rejected')
			if (failed.length === replies.length) {
				const reason = failed[0].reason
				if (refusalCodes.includes(reason?.code)) sendError = reason
				else retryWarning = 'No reply confirmed this message. Check the room before sending again.'
				return
			}
			if (failed.length) retryWarning = 'Message confirmed. Some retry requests failed.'
			draft = ''
			sendError = null
		} finally {
			sending = false
		}
	}
</script>

<div class="max-w-2xl mx-auto p-8 space-y-4">
	<header class="flex items-center justify-between">
		<div>
			<a href="/demos/chat" class="link link-hover text-sm text-muted">&larr; Rooms</a>
			<h1 class="page-title mt-2">
				Chat: <span class="font-mono">{roomId}</span>
			</h1>
		</div>
		<div class="text-xs text-muted" data-testid="presence-count">
			{presence.length} online
		</div>
	</header>

	{#if denied}
		<div class="alert border border-error bg-base-200 text-base-content" role="alert" data-testid="forbidden-banner">
			<div>
				<div class="font-semibold">Forbidden</div>
				<div class="text-sm">
					This room is members-only. The server denied the
					subscribe with <code>FORBIDDEN</code>.
				</div>
			</div>
		</div>
	{:else if unavailable === 'FULL'}
		<div class="alert alert-warning" data-testid="room-full-banner">
			<div>
				<div class="font-semibold">Chat capacity reached</div>
				<div class="text-xs">
					Chat limits apply to each visitor, each network and the whole demo.
					Capacity returns as rooms close and messages expire or are cleared.
					{#if error?.code === 'FULL'}
						Open General or Random from the <a href="/demos/chat" class="link">room list</a>,
						or return to this room later.
					{:else}
						You can retry this message here.
					{/if}
				</div>
			</div>
		</div>
	{:else if unavailable === 'CHAT_CHECKING'}
		<div class="alert alert-info" role="status" data-testid="room-checking-banner">
			{error?.code === 'CHAT_CHECKING'
				? 'Chat storage limits are being checked. Reload this room in a moment.'
				: 'Chat storage limits are being checked. You can retry this message shortly.'}
		</div>
	{:else if unavailable === 'UNAUTHENTICATED'}
		<div class="alert alert-warning" data-testid="room-session-banner">Your session has ended. Reload to join as a new visitor.</div>
	{:else if unavailable === 'UNAVAILABLE'}
		<div class="alert alert-warning" data-testid="room-storage-banner">
			Chat storage is temporarily unavailable. Reload to reconnect.
		</div>
	{:else if unavailable === 'VALIDATION'}
		<div class="alert alert-warning" data-testid="room-name-banner">
			<div>
				<div class="font-semibold">Not a room name</div>
				<div class="text-xs">
					Room names use letters, digits, - and _, up to 64 characters. Pick one
					from the <a href="/demos/chat" class="link">room list</a>.
				</div>
			</div>
		</div>
	{:else if error}
		<div class="alert alert-warning">
			<div>
				<div class="font-semibold">{error.code ?? 'ERROR'}</div>
				<div class="text-xs">{error.message ?? ''}</div>
			</div>
		</div>
	{/if}

	{#if !blocked}
		<div class="card bg-base-200 shadow">
			<div class="card-body py-3">
				<h2 class="section-title card-title">Online</h2>
				<ul class="flex flex-wrap gap-2 text-xs">
					{#each presence as user (user.key)}
						{@const color = user.data?.color ?? '#888'}
						<li class="badge gap-1" style:background-color={color} style:color={labelColorOn(color)}>
							{user.data?.name ?? 'anon'}
						</li>
					{:else}
						<li class="text-muted">Nobody else here yet.</li>
					{/each}
				</ul>
			</div>
		</div>
	{/if}

	<div class="card bg-base-100 border border-base-300 min-h-[20rem]">
		<div class="card-body py-3">
			<h2 class="section-title card-title">Messages</h2>
			{#if !blocked}
				<p class="text-xs text-muted" data-testid="chat-retention">
					Rooms keep up to 100 recent messages. Messages expire after two hours without a post.
					The demo clears batches periodically, and visitors can erase their own messages sooner.
				</p>
			{/if}
			<ul class="space-y-1 text-sm" data-testid="messages">
				{#each messages as msg (msg.id)}
					<li class="flex gap-2 items-baseline">
						<span class="font-semibold border-s-2 ps-1" style:border-inline-start-color={msg.color}>{msg.name}</span>
						<span class="min-w-0 [overflow-wrap:anywhere]">{msg.text}</span>
						<span class="text-muted text-xs ml-auto shrink-0">
							{new Date(msg.ts).toLocaleTimeString()}
						</span>
					</li>
				{:else}
					<li class="text-muted text-center py-4">
						{denied ? 'No access.' : blocked ? 'Messages unavailable.' : 'No messages yet. Be the first.'}
					</li>
				{/each}
			</ul>
		</div>
	</div>

	<form onsubmit={handleSend} class="flex flex-wrap gap-2">
		<input
			class="input input-bordered min-w-0 basis-full sm:flex-1"
			bind:value={draft}
			placeholder={denied ? 'Cannot send to a denied room' : blocked ? 'This room is not available' : 'Type a message...'}
			aria-label="Message"
			disabled={blocked || sending}
			data-testid="message-input"
		/>
		<button
			type="submit"
			class="btn btn-primary"
			disabled={blocked || sending || !draft.trim()}
			data-testid="send-button"
		>
			Send
		</button>
		<button
			type="button"
			class="btn btn-warning"
			onclick={handleRetryFive}
			disabled={blocked || sending || !draft.trim()}
			data-testid="retry-five-button"
		>
			Retry x5 (same key)
		</button>
	</form>
	{#if retryWarning}
		<p class="text-warning" role="alert">{retryWarning}</p>
	{/if}

	{#if !blocked}
	<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2">
		<p>
			Server: <code>chat = live.room()</code> with topic
			<code>demos:chat:&#123;roomId&#125;</code>;
			<code>sendMessage = live.idempotent(&#123; ttl: 30 &#125;, ...)</code>.
		</p>
		<p>
			Send fires one RPC per click with a fresh idempotencyKey.
			Retry x5 fires five rapid RPCs with the same key; only the
			first runs the handler, the other four return the cached
			result. One intent, one message.
		</p>
		<p>
			Open this page in two tabs to see realtime fan-out and
			the presence list update as users join and leave.
		</p>
		{#if lastSentKey}
			<p class="font-mono text-[10px] text-muted">
				Last idempotencyKey: {lastSentKey}
			</p>
		{/if}
	</aside>
	{/if}
</div>
