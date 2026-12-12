<!--
	/demos/forget - right to erasure.

	Three stacked steps: leave traces (app log + idempotency cache, on
	top of the presence + push registrations every visitor already
	has), audit the app-side count, then Forget me. The forget result's
	per-surface removal counts render as the erasure audit table. Forget
	me ends the session first, so afterwards this page is disconnected
	and offers a reload as a new visitor.
-->
<script>
	import { confirmDestructive } from '$lib/confirm-destructive'
	import { onMount } from 'svelte'
	import { leaveTraces, saveDraft, auditTraces, erasureSubject, forgetMe } from '$live/demos/forget'
	import { revoked } from 'svelte-adapter-uws/client'

	// Pin once per visit. A reconnect or a layout refresh cannot change the
	// subject that this page displays and submits for a retry.
	let me = $state(/** @type {{ id: string, name: string, color: string } | null} */ (null))
	let identifying = $state(false)
	let subjectError = $state('')

	async function identify() {
		if (me || identifying) return
		identifying = true
		subjectError = ''
		try { me = await erasureSubject() }
		catch (error) { subjectError = error?.message ?? 'Could not confirm the connected visitor.' }
		finally { identifying = false }
	}
	onMount(() => { void identify() })

	let traces = $state(/** @type {{ added: number, total: number, draftSavedAt: number | null } | null} */ (null))
	let audit = $state(/** @type {{ appLog: number } | null} */ (null))
	let forgetResult = $state(/** @type {{ ok: boolean, at: number, rowsAffected: number, surfaces: Record<string, number>, scopes: Array<{ tenantId: string | null, rowsAffected: number }> } | null} */ (null))
	// What an erasure that did not finish already erased, and what is left.
	let incomplete = $state(/** @type {{ erased: { app: Record<string, number>, scopes: Array<{ tenantId: string | null, rowsAffected: number }> }, left: { app: string[], scopes: Array<{ tenantId: string | null, code: string }> } } | null} */ (null))
	let lastError = $state('')
	// Which step's handler produced lastError, so the message renders in
	// the card that caused it instead of always in step 3.
	let errorStep = $state('')
	let busyLeave = $state(false)
	let busyAudit = $state(false)
	let busyForget = $state(false)
	// Set once the erasure ended this identity's session: in this tab after
	// Forget me, or in any tab whose socket the server revoked.
	let erasedHere = $state(false)
	let erasureAttempted = $state(false)
	// Set once the socket answers as a different visitor than the pinned one,
	// after a reconnect that came back with a new identity.
	let identityChanged = $state(false)
	let cookieExpired = $state(/** @type {boolean | null} */ (null))
	const sessionEnded = $derived(erasedHere || $revoked?.reason === 'session_revoked')
	// After an erasure that did not finish, the socket answers only Forget me.
	const onlyForget = $derived(sessionEnded || erasureAttempted)

	/** @param {string | null} tenantId */
	const scopeLabel = (tenantId) => tenantId ?? 'no tenant'

	// Kept after Forget me, with how long. Rows inside shared lists carry a
	// name or id but have no index by id, so the erasure cannot find them
	// without scanning every list.
	const kept = [
		['Chat messages', 'name and id', 'the last 100 per room; messages expire 2 hours after the last post, including in an occupied room'],
		['Board notes', 'display name', 'until the board is deleted after an hour without activity. Notes on the stress-test board are eligible for cleanup after 24 hours.'],
		['Board note and activity updates', 'display name', 'up to 200 entries per board and scope in each replay buffer for 1 hour after the last event. Open tabs keep the last 30 activity entries.'],
		['Board storage network allowance', 'a stamp derived from a keyed digest of the network address (shared by an IPv6 /64)', 'until the board, note or undo receipt is removed'],
		['Job submission allowances', 'the receipt scope, a keyed address digest and a digest derived from the session token and tenant when present', 'allowance expires after 30 seconds for unused permits or 10 minutes for confirmed submissions. The next committed admission check or scheduled cleanup deletes the expired record. Cleanup runs every 30 minutes by default and can be disabled.'],
		['Board storage and RPC allowances for connections without a session cookie', 'a keyed digest of the network address (shared by an IPv6 /64)', 'board allowances are released with their stored records; the RPC counter follows its normal 10-second window'],
		['Shared RPC network allowance', 'a keyed digest of the network address (shared by an IPv6 /64)', 'the current 10-second request window'],
		['Shared chat network allowances', 'a keyed digest of the network address (shared by an IPv6 /64)', 'room slots stay until their lease ends and bytes stay until the messages are removed'],
		['Board and note creation idempotency cache on other replicas', 'id and cached board or note result', 'up to 60 seconds per replica (in-memory on replicas other than the one that ran the erasure)'],
		['Undo receipts of notes you deleted', 'id and the note', 'restore is available for 30 seconds. The record stays until the next per-minute cleanup.'],
		['Notifications you scheduled or received', 'name and id', 'until delivered, at most 2 minutes; the activity feed keeps names in its last 50 entries'],
		['Auction lots and bids', 'name and id', 'until the lot settles (lots run at most 30 seconds); the results list keeps its last 30'],
		['Flash-sale purchases', 'name and id', 'the last 30 purchases, until someone resets the sale'],
		['Uploads', 'name and id', 'the last 30 files or 50 MB, until the upload sweep (every 5 minutes by default, skipped while an upload runs)'],
		['Effect orders, the denials audit log, the tenants pad, the offline guestbook', 'name', 'their last 30, 200 per org, 20 per tenant and 50 entries'],
		['The multiplayer headline', 'name', 'until someone posts a new one'],
		['Shared control editor labels', 'display name', 'Top-K and News keep the latest editor label for up to 10 minutes in Redis. A flag keeps its editor label with its current value until another edit or the scheduled demo reset. Open tabs can retain the displayed label until their next update.'],
		['Mood totals on the other replicas', 'your score', 'until the round ends, within a minute'],
		['Session revocations (connections with a session cookie only)', 'a hash of your id', 'the revocation stream keeps roughly the last 10,000 revocations'],
		['Webhook dead-letter marker', 'your id', '10 minutes']
	]

	/** @param {any} err @param {string} step */
	function showError(err, step) {
		lastError = err?.code ? `${err.code}: ${err.message ?? ''}` : (err?.message ?? String(err))
		errorStep = step
		if (err?.code === 'IDENTITY_CHANGED') identityChanged = true
	}

	async function handleLeaveTraces() {
		if (busyLeave || !me || identityChanged) return
		busyLeave = true
		lastError = ''
		try {
			const [log, draft] = await Promise.all([leaveTraces(me.id), saveDraft(me.id)])
			traces = {
				added: log?.added ?? 0,
				total: log?.total ?? 0,
				draftSavedAt: draft?.savedAt ?? null
			}
		} catch (err) {
			showError(err, 'traces')
		} finally {
			busyLeave = false
		}
	}

	async function handleAudit() {
		if (busyAudit || !me || identityChanged) return
		busyAudit = true
		lastError = ''
		try {
			audit = await auditTraces(me.id)
		} catch (err) {
			showError(err, 'audit')
		} finally {
			busyAudit = false
		}
	}

	async function handleForget() {
		if (busyForget || !me || identityChanged) return
		if (!await confirmDestructive("End this connection, revoke any matching session and erase this identity's traces, listed account records, and framework state in every scope on this replica? Other replicas can retain in-memory data. This cannot be undone. See What stays, and for how long for retained data.", { personal: true, label: 'Forget me' })) return
		if (identityChanged) return
		busyForget = true
		lastError = ''
		const retry = erasureAttempted
		try {
			erasureAttempted = true
			forgetResult = await forgetMe(me.id)
			incomplete = null
			traces = null
			audit = null
			erasedHere = true
			// The socket cannot set cookies; drop the dead one over HTTP.
			try {
				const response = await fetch('/demos/forget/session', { method: 'DELETE' })
				cookieExpired = response.ok
			} catch {
				cookieExpired = false
			}
		} catch (err) {
			showError(err, 'forget')
			if (err?.code === 'IDENTITY_CHANGED') {
				// The refusal came before anything was revoked or erased here.
				erasureAttempted = retry
				if (retry) lastError = 'IDENTITY_CHANGED: This connection now belongs to a different visitor, so the earlier erasure cannot be finished or confirmed here.'
			}
			const details = err?.code === 'FORGET_INCOMPLETE' ? err.details : null
			if (details?.erased && details?.left) incomplete = details
		} finally {
			busyForget = false
		}
	}

	const surfaceRows = $derived(forgetResult ? Object.entries(forgetResult.surfaces) : [])
</script>

{#snippet identityNotice()}
	<div class="alert alert-warning text-xs flex-col items-start" role="status" data-testid="fg-identity-changed">
		<p>
			Reload to continue as a new visitor.
			What remains of the earlier visitor is not linked to this connection, so it is not erased here:
			rows in shared lists stay as listed under What stays, and its other records keep their usual
			retention (its trace log expires an hour after its first entry).
		</p>
		<button class="btn btn-sm pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={() => location.reload()} data-testid="fg-identity-reload">Reload</button>
	</div>
{/snippet}

<div class="max-w-3xl mx-auto p-8 space-y-4">
	<header>
		<h1 class="page-title mt-2">Right to erasure: <code>live.forget</code></h1>
		<p class="text-sm text-muted mt-1">
			One server call per tenant scope purges what the framework stores about a
			user - push registry and sessions, presence rosters, rate-limit buckets,
			idempotency cached results, dead-letter entries - resets aggregates under
			their erasure policy, and resolves only after the durable store confirms.
			The result is a per-surface audit: <code>&#123; ok, at, rowsAffected, surfaces &#125;</code>.
			This demo erases <strong>you</strong> (the server uses <code>ctx.user.id</code>,
			never a wire-supplied id).
		</p>
		{#if me && identityChanged}
			<p class="text-xs text-muted mt-1" data-testid="fg-identity-earlier">
				This tab opened as
				<span class="inline-block w-2 h-2 rounded-full align-middle" style:background={me.color}></span>
				<strong>{me.name}</strong>
				<span class="font-mono">({me.id.slice(0, 8)})</span>
				- its connection now belongs to a different visitor, so this page no longer writes, counts or erases anything.
			</p>
		{:else if me}
			<p class="text-xs text-muted mt-1">
				You are
				<span class="inline-block w-2 h-2 rounded-full align-middle" style:background={me.color}></span>
				<strong>{me.name}</strong>
				<span class="font-mono">({me.id.slice(0, 8)})</span>
				- the identity that gets erased below.
			</p>
		{:else if subjectError}
			<p role="alert" class="text-sm text-error">{subjectError}</p>
			<button class="btn btn-sm pointer-coarse:min-h-11" onclick={identify}>Retry connection</button>
		{:else}
			<p role="status" class="text-sm text-muted">Confirming the connected visitor...</p>
		{/if}
	</header>

	<!-- Step 1: leave traces -->
	<section class="card bg-base-200" data-testid="fg-traces-section">
		<div class="card-body py-3 space-y-2">
			<h2 class="section-title card-title">1. Leave traces</h2>
			<p class="text-xs text-muted">
				Writes three entries to an app-owned Redis log keyed by your user id (one
				log per identity, whatever tenant your session carries). The log can hold up to 96 rows or 8 KiB
				for one hour from its first entry. Visitors who share a network address also share an allowance for new logs.
				It also caches a
				cluster-shared idempotent RPC result keyed by you. Your presence entry and
				push registration already exist just from having this tab open.
			</p>
			<div>
				<!-- Compact on fine pointers, 44px floor where taps land. -->
				<button class="btn btn-sm btn-primary pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={handleLeaveTraces} disabled={!me || busyLeave || onlyForget || identityChanged} data-testid="fg-leave-traces">
					{busyLeave ? 'Writing...' : 'Leave traces'}
				</button>
			</div>
			{#if traces}
				<ul
					class="text-xs font-mono space-y-1"
					data-testid="fg-traces-result"
					data-state={`${traces.total}:${traces.draftSavedAt ?? ''}`}
				>
					<li data-testid="fg-traces-applog">app log: +{traces.added} entries ({traces.total} total for you)</li>
					<li data-testid="fg-traces-draft">idempotency cache: draft result cached{traces.draftSavedAt ? ` at ${new Date(traces.draftSavedAt).toLocaleTimeString()}` : ''}</li>
					<li class="text-muted">presence roster: live entry (from this connection)</li>
					<li class="text-muted">push registry: live registration (from the layout)</li>
				</ul>
			{/if}
			{#if lastError && errorStep === 'traces'}
				<p class="text-xs text-error" data-testid="fg-error-traces">{lastError}</p>
				{#if identityChanged}{@render identityNotice()}{/if}
			{/if}
		</div>
	</section>

	<!-- Step 2: audit -->
	<section class="card bg-base-100 border border-base-300" data-testid="fg-audit-section">
		<div class="card-body py-3 space-y-2">
			<h2 class="section-title card-title">2. Audit (app-side)</h2>
			<p class="text-xs text-muted">
				The app can only count its own storage: your log's total, from every
				tenant your session has carried. Framework-internal surfaces are not
				enumerable from app code - the authoritative audit is the surfaces map
				<code>live.forget</code> returns in step 3.
			</p>
			<div class="flex items-center gap-3">
				<button class="btn btn-sm pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={handleAudit} disabled={!me || busyAudit || onlyForget || identityChanged} data-testid="fg-audit">
					{busyAudit ? 'Counting...' : 'Audit my traces'}
				</button>
				{#if audit}
					<span class="text-sm font-mono">
						app log entries: <strong data-testid="fg-audit-applog">{audit.appLog}</strong>
					</span>
				{/if}
			</div>
			{#if lastError && errorStep === 'audit'}
				<p class="text-xs text-error" data-testid="fg-error-audit">{lastError}</p>
				{#if identityChanged}{@render identityNotice()}{/if}
			{/if}
		</div>
	</section>

	<!-- Step 3: forget -->
	<section class="card bg-base-100 border border-base-300" data-testid="fg-forget-section">
		<div class="card-body py-3 space-y-2">
			<h2 class="section-title card-title">3. Forget me</h2>
			<p class="text-sm text-muted" data-testid="fg-consequence">
				With a session cookie, Forget me revokes this identity's session and asks every replica to close its tabs.
				Without a cookie, only this connection belongs to the identity shown above.
				In both cases, erasure covers all three scopes (no tenant, Acme and Globex).
				This request covers the listed records in shared storage and in memory on this replica.
				Other replicas can retain in-memory data. If a step fails, keep this connection open to retry.
				Closing it can leave work unfinished. There is no background retry.
				After a successful response, this tab asks the browser to clear any matching session cookie.
			</p>
			<ul class="text-xs text-muted list-disc pl-5 space-y-0.5" data-testid="fg-erased-list">
				<li>your trace log from step 1</li>
				<li>your entry in the privacy demo's round of contributors</li>
				<li>your flash-sale coupon holder record and active auction seller index</li>
				<li>your submitted jobs and durable submission receipts from /demos/jobs</li>
				<li>for connections with a session cookie, your board storage ownership stamps, your link to retained chat storage reservations, and your RPC rate-limit counter</li>
				<li>your cached results of chat posts, checkouts, guestbook entries and coupon claims</li>
				<li>
					what the framework stores about you: push registrations, presence and
					cursor entries, cached idempotent results such as the draft, webhook dead
					letters, its own rate-limit buckets, and the durable copies of these
				</li>
				<li>the privacy demo's mood totals on the replica that runs the erasure</li>
			</ul>
			<details class="text-xs" data-testid="fg-kept">
				<summary class="cursor-pointer text-muted">What stays, and for how long</summary>
				<table class="table table-xs mt-1">
					<thead>
						<tr><th>what</th><th>holds</th><th>kept</th></tr>
					</thead>
					<tbody>
						{#each kept as [what, holds, until] (what)}
							<tr data-testid="fg-kept-row"><td>{what}</td><td>{holds}</td><td>{until}</td></tr>
						{/each}
					</tbody>
				</table>
				<p class="text-muted mt-1">
					Shared lists carry your name or id without an index by id, so the
					erasure cannot find your rows without scanning every list.
				</p>
			</details>
			<div>
				<button class="btn btn-sm btn-outline btn-error pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={handleForget} disabled={!me || busyForget || sessionEnded || identityChanged} data-testid="fg-forget">
					{busyForget ? 'Erasing...' : 'Forget me'}
				</button>
			</div>
			{#if forgetResult}
				<div class="space-y-2" data-testid="fg-forget-result" data-at={forgetResult.at}>
					<p class="text-sm font-mono">
						Confirmed by this replica <strong data-testid="fg-forget-ok">{String(forgetResult.ok)}</strong>
						{#if forgetResult.at}at <span data-testid="fg-forget-at">{new Date(forgetResult.at).toLocaleTimeString()}</span>{/if},
						rows affected: <strong data-testid="fg-forget-rows">{forgetResult.rowsAffected}</strong>
					</p>
					<table class="table table-xs" data-testid="fg-surfaces-table">
						<thead>
							<tr><th>surface</th><th class="text-right">rows removed</th></tr>
						</thead>
						<tbody>
							{#each surfaceRows as [name, count] (name)}
								<tr data-testid="fg-surface-row">
									<td class="font-mono" data-testid="fg-surface-name">{name}</td>
									<td class="font-mono text-right" data-testid="fg-surface-count">{count}</td>
								</tr>
							{/each}
						</tbody>
					</table>
					<ul class="text-xs font-mono" data-testid="fg-scopes">
						{#each forgetResult.scopes ?? [] as scope (scope.tenantId ?? '')}
							<li data-testid="fg-scope-row" data-tenant={scope.tenantId ?? ''}>{scopeLabel(scope.tenantId)}: {scope.rowsAffected} rows</li>
						{/each}
					</ul>
					<p class="text-xs text-muted">
						The framework rows are the sum over the three scopes; each scope's call
						resolved only after the durable store confirmed. The audit lists the rows removed for this visitor.
						Shared network allowances follow their normal retention windows.
						Aggregates belong to the process,
						not to a tenant, so <code>aggregateCohorts</code> counts the holders
						reset once, not once per scope.
					</p>
				</div>
			{/if}
			{#if incomplete}
				<div class="alert alert-warning text-xs flex-col items-start" role="status" data-testid="fg-incomplete">
					<p>
						Not finished. Still to erase:
						<span data-testid="fg-incomplete-left">{[...incomplete.left.app, ...incomplete.left.scopes.map((scope) => `framework state for ${scopeLabel(scope.tenantId)}`)].join(', ')}</span>.
						{#if !identityChanged}Press Forget me again on this connection to retry.{/if}
					</p>
					<p data-testid="fg-incomplete-erased">
						Already erased:
						{[...Object.entries(incomplete.erased.app).map(([name, count]) => `${name} (${count})`), ...incomplete.erased.scopes.map((scope) => `framework state for ${scopeLabel(scope.tenantId)} (${scope.rowsAffected} rows)`)].join(', ') || 'nothing'}.
					</p>
				</div>
			{/if}
			{#if sessionEnded}
				<div class="alert alert-info text-sm" role="status" data-testid="fg-session-ended" data-cookie-expired={cookieExpired === null ? '' : String(cookieExpired)}>
					<span>
						{#if erasedHere}
							Your session ended. This replica confirmed its own changes and the shared storage updates.
						{:else if erasureAttempted}
							Your session ended before this tab could confirm the erasure result.
						{:else}
							Your session ended in another tab. Check that tab for the erasure result.
						{/if}
					{#if cookieExpired === false}<span data-testid="fg-cookie-unconfirmed">The browser did not confirm clearing the session cookie.</span>{/if}
						Reload to continue as a new visitor.
					</span>
					<button class="btn btn-sm pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={() => location.reload()} data-testid="fg-reload">Reload</button>
				</div>
			{/if}
			{#if lastError && errorStep === 'forget'}
				<p class="text-xs text-error" data-testid="fg-error">{lastError}</p>
				{#if identityChanged}{@render identityNotice()}{/if}
			{/if}
		</div>
	</section>

	<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2">
		<p>
			Server: <code>await live.forget(ctx.user.id, &#123; tenantId, scope: 'worker', aggregateErasure, onForget &#125;)</code>
			once for each scope a session can carry, inside a plain <code>live()</code> RPC, on the
			replica that serves it. <code>aggregateErasure</code> is one token issued by the aggregate
			generation store the replicas share.
			<code>live.forget</code> is a server action
			(not reachable from the wire), so the app owns the authorization at the call site -
			here the caller may only erase themselves; an admin path erasing others would add
			its own gate.
		</p>
		<p>
			For a visitor with a session cookie, the RPC revokes the session in Redis and queues a notice for the other replicas.
			Each replica closes matching sockets when it receives that notice. Work already in
			progress can still finish. The client handles close code <code>4403</code> as a revoked session.
		</p>
		<p>
			The <code>onForget</code> audit hook receives a <strong>hashed</strong> userId, so the
			audit log stays PII-free. The result is constant-shape: <code>ok</code> is always
			<code>true</code> on completion, so re-exposing it cannot become a user-existence
			oracle as long as the row counts are mapped away. Wired app-wide via
			<code>configureForget(&#123; store: createForgetStore(...), platform &#125;)</code>.
			See <a class="link" href="https://github.com/lanteanio/svelte-realtime-demo/blob/main/src/live/demos/forget.js" target="_blank" rel="noopener noreferrer">forget.js</a>.
		</p>
	</aside>
</div>
