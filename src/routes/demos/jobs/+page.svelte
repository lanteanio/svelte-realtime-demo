<!--
	/demos/jobs - durable Postgres-backed task runner with Redis fence,
	retry policy, force-takeover, and live polling via live.cron.

	Pick a duration + outcome mode. Click Enqueue. The task lands in
	Postgres; the runner's dispatch sweep claims it within ~1s and
	starts running the registered handler. Watch the row transition
	pending -> running -> committed/failed.

	On a running row, click Force takeover. We expire the fence in
	Postgres (and the demo's force-takeover RPC also gives the recovery
	sweep a head start). The original handler's heartbeat sees the
	fence drift and aborts; the recovery sweep rearms the row with a
	new fence; if mode = fail-once and we're past attempt 1, it commits.

	Powered by createTaskRunner + createRedisFence + createIdempotencyStore
	+ live.cron, all wired in src/lib/server/tasks.js.
-->
<script>
	import ResetNotice from '$lib/components/ResetNotice.svelte'
	import { status } from 'svelte-adapter-uws/client'
	import { confirmDestructive } from '$lib/confirm-destructive'
	import {
		resetNotice,
		jobsList,
		jobsStats,
		enqueueJob,
		lookupJobReceipt,
		forceTakeover,
		clearJobs,
		myJobsState
	} from '$live/demos/jobs'

	let available = $state(true)
	// Why the job runner is stopped when Postgres itself is there: the server
	// names the job table that does not match its task runner.
	let stoppedReason = $state('')
	let fenceEnabled = $state(null)
	let modes = $state(['succeed', 'fail-once', 'fail-always'])

	let list = $state([])
	let listLoaded = $state(false)
	let stats = $state({ pending: 0, running: 0, committed: 0, failed: 0, total: 0 })

	let durationSec = $state(2)
	let mode = $state('succeed')
	let busy = $state(false)
	let lastError = $state('')
	let clearError = $state('')
	// Takeover failures land on the row that caused them, not in the form.
	let rowErrors = $state({})
	// Liveness: when the 1Hz stats tick last arrived.
	let lastTickAt = $state(0)

	$effect(() => {
		const offs = [
			jobsList.subscribe((v) => { if (Array.isArray(v)) { list = v; listLoaded = true } }),
			// Only a real snapshot counts as a tick. The store emits undefined
			// synchronously on subscribe, and stamping that moment claimed a live
			// 1Hz tick before the stream had delivered anything at all.
			jobsStats.subscribe((v) => {
				if (v == null) return
				stats = v
				lastTickAt = Date.now()
			})
		]
		return () => { for (const off of offs) off() }
	})

	let scope = $state('')
	let temporaryIdentity = $state(false)
	let receiptLifetimeMs = 0
	let submission = $state(null)
	let expired = $state(false)

	function remember(value) {
		submission = value
		try {
			const key = 'demo-jobs-submission:' + scope
			if (value) sessionStorage.setItem(key, JSON.stringify(value))
			else sessionStorage.removeItem(key)
		} catch { /* the current tab retains its in-memory copy */ }
	}

	function restore() {
		try {
			const saved = JSON.parse(sessionStorage.getItem('demo-jobs-submission:' + scope) ?? 'null')
			if (saved?.receiptScope === scope && typeof saved.idempotencyKey === 'string'
				&& Number.isFinite(saved.retryUntil) && Number.isFinite(saved.durationMs) && modes.includes(saved.mode)) {
				submission = saved
				if (!saved.receipt) {
					durationSec = saved.durationMs / 1000
					mode = saved.mode
				}
				expired = Date.now() >= saved.retryUntil
			}
		} catch { /* ignore an unreadable saved submission */ }
	}

	let stateRequest = 0
	async function refreshJobsState() {
		const seq = ++stateRequest
		try {
			const s = await myJobsState()
			if (seq !== stateRequest) return
			available = Boolean(s?.available)
			stoppedReason = s?.unavailable && s.unavailable.reason !== 'postgres' ? String(s.unavailable.message ?? '') : ''
			fenceEnabled = Boolean(s?.fenceEnabled)
			modes = Array.isArray(s?.modes) ? s.modes : modes
			const nextScope = s?.receiptScope ?? ''
			temporaryIdentity = s?.temporaryIdentity === true
			receiptLifetimeMs = s?.receiptLifetimeMs ?? 0
			if (nextScope !== scope) {
				scope = nextScope
				submission = null
				expired = false
				lastError = ''
				if (scope) restore()
			}
		} catch { /* a later reconnect retries state sync */ }
	}

	$effect(() => {
		let previousStatus = null
		const off = status.subscribe((value) => {
			if (value === 'open' && previousStatus !== 'open') {
				refreshJobsState()
			}
			previousStatus = value
		})
		return () => { stateRequest++; off() }
	})

	async function handleEnqueue(e) {
		e.preventDefault()
		if (busy || !available || !scope) return
		const pending = submission && !submission.receipt
		if (pending && Date.now() >= submission.retryUntil) {
			expired = true
			lastError = 'The retry window has ended. Check for a receipt before starting another job.'
			return
		}
		if (!pending) {
			expired = false
			remember({
				receiptScope: scope, idempotencyKey: crypto.randomUUID(),
				durationMs: Math.round(durationSec * 1000), mode,
				retryUntil: Date.now() + receiptLifetimeMs
			})
		}
		const current = submission
		busy = true
		lastError = ''
		try {
			const { idempotencyKey, receiptScope, durationMs, mode } = current
			const receipt = await enqueueJob({ idempotencyKey, receiptScope, durationMs, mode })
			if (scope === current.receiptScope) {
				remember({ ...current, receipt, retryUntil: receipt.dedupExpiresAt })
			}
		} catch (err) {
			if (scope === current.receiptScope) {
				if (err?.code === 'FULL' && !pending) remember(null)
				lastError = err?.code === 'CONFLICT' || err?.code === 'SCOPE_CHANGED' || err?.code === 'FULL'
					? err.message : 'Submission unconfirmed. Check its receipt or retry the same job.'
			}
		} finally { busy = false }
	}

	async function checkReceipt() {
		if (busy || !submission) return
		const current = submission
		busy = true
		try {
			const receipt = await lookupJobReceipt({
				idempotencyKey: current.idempotencyKey, receiptScope: current.receiptScope
			})
			if (scope !== current.receiptScope) return
			if (receipt) {
				remember({ ...current, receipt, retryUntil: receipt.dedupExpiresAt })
				lastError = ''
			} else {
				expired = Date.now() >= current.retryUntil
				lastError = expired ? 'The receipt window has ended. The earlier job may have run.'
					: 'No receipt is visible yet. Retry uses the same key and settings.'
			}
		} catch {
			if (scope === current.receiptScope) lastError = 'The receipt could not be checked. Try again.'
		} finally { busy = false }
	}

	async function handleForceTakeover(taskId) {
		if (!available) return
		try {
			await forceTakeover(taskId)
			if (rowErrors[taskId]) {
				const { [taskId]: gone, ...rest } = rowErrors
				rowErrors = rest
			}
		} catch (err) {
			rowErrors = { ...rowErrors, [taskId]: err?.message ?? String(err) }
		}
	}

	async function handleClear() {
		if (!available) return
		if (!await confirmDestructive('Clear all shared jobs?')) return
		clearError = ''
		try {
			await clearJobs()
		} catch (err) {
			// Scoped to the Clear control's own surface: routing this into
			// lastError put a clear-all failure inside the enqueue form, which
			// had nothing to do with it.
			clearError = err?.message ?? String(err)
		}
	}

	function fmtTime(ms) {
		if (!ms) return ''
		return new Date(ms).toLocaleTimeString()
	}

	function statusColor(status) {
		if (status === 'committed') return 'badge-success'
		if (status === 'failed') return 'badge-error'
		if (status === 'running') return 'badge-info'
		return 'badge-ghost'
	}

	function summarizeInput(input) {
		if (!input) return ''
		const dur = input.durationMs ? `${(input.durationMs / 1000).toFixed(1)}s` : ''
		const m = input.mode ? input.mode : ''
		return [dur, m].filter(Boolean).join(' / ')
	}
</script>

<div class="max-w-5xl mx-auto p-8 space-y-4">
	<header>

		<h1 class="page-title mt-2">Jobs: durable task runner with fence + retry + force-takeover</h1>
		<p class="text-sm text-muted mt-1">
			Postgres-backed task framework via <code>createTaskRunner</code>. Per-attempt fence in
			Postgres + an optional Redis mirror via <code>createRedisFence</code>.
			<code>live.cron</code> runs a 1Hz refresh tick that
			polls the shared task table and publishes its rows and statistics to every visitor.
		</p>
		<ResetNotice notice={$resetNotice} action="Jobs cleared" />
	</header>

	{#if !available && stoppedReason}
		<div class="alert alert-warning" data-testid="jobs-stopped">
			<div>
				<h2 class="section-title">Jobs unavailable</h2>
				<p class="text-xs" data-testid="jobs-stopped-reason">{stoppedReason}</p>
			</div>
		</div>
	{:else if !available}
		<div class="alert alert-warning" data-testid="jobs-unavailable">
			<div>
				<h2 class="section-title">Postgres required</h2>
				<p class="text-xs">
					This demo needs <code>DATABASE_URL</code> wired to a running Postgres instance.
					The repo's <code>.env</code> points at <code>localhost:5434</code>; make sure the
					<code>srdemo-pg</code> container is up (<code>docker start srdemo-pg</code>).
				</p>
			</div>
		</div>
	{:else}
		<div class="card bg-base-200" data-testid="jobs-stats-strip">
			<div class="card-body py-3 grid grid-cols-2 @2xl:grid-cols-3 @3xl:grid-cols-5 gap-3 text-sm">
				<div>
					<div class="text-xs text-muted">Pending</div>
					<div class="font-mono text-lg" data-testid="stat-pending">{lastTickAt ? stats.pending : '-'}</div>
				</div>
				<div>
					<div class="text-xs text-muted">Running</div>
					<div class="font-mono text-lg" data-testid="stat-running">{lastTickAt ? stats.running : '-'}</div>
				</div>
				<div>
					<div class="text-xs text-muted">Committed</div>
					<div class="font-mono text-lg" data-testid="stat-committed">{lastTickAt ? stats.committed : '-'}</div>
				</div>
				<div>
					<div class="text-xs text-muted">Failed</div>
					<div class="font-mono text-lg" data-testid="stat-failed">{lastTickAt ? stats.failed : '-'}</div>
				</div>
				<div>
					<div class="text-xs text-muted">Total</div>
					<div class="font-mono text-lg" data-testid="stat-total">{lastTickAt ? stats.total : '-'}</div>
				</div>
				<!-- Liveness at a glance, even with every counter at zero. -->
				<div class="col-span-full text-right text-xs text-muted" data-testid="jobs-last-tick">
					{#if lastTickAt}
						last tick {fmtTime(lastTickAt)}
					{:else}
						<span role="status"><span class="loading loading-spinner loading-xs" aria-hidden="true"></span> Waiting for task statistics...</span>
					{/if}
				</div>
			</div>
		</div>

		<form class="card bg-base-100 border border-base-300" onsubmit={handleEnqueue} data-testid="jobs-enqueue-form">
			<div class="card-body py-3 space-y-2">
				<h2 class="section-title card-title">Enqueue simulate-work</h2>
				<div class="flex flex-wrap gap-3 items-end">
					<label class="flex flex-col gap-1 flex-1 min-w-[10rem]">
						<span class="text-muted text-xs">Duration ({durationSec.toFixed(1)}s)</span>
						<input
							type="range"
							class="range range-sm pointer-coarse:range-lg pointer-coarse:min-h-11"
							min="0.4" max="15" step="0.1"
							disabled={busy || Boolean(submission && !submission.receipt)} bind:value={durationSec}
							data-testid="jobs-duration-input"
						/>
						<div class="flex justify-between text-[10px] text-muted">
							<span>0.4s</span>
							<span>15s</span>
						</div>
					</label>
					<label class="flex flex-col gap-1 min-w-[12rem]">
						<span class="text-muted text-xs">Mode</span>
						<select class="select select-sm select-bordered" disabled={busy || Boolean(submission && !submission.receipt)} bind:value={mode} data-testid="jobs-mode-input">
							{#each modes as m (m)}
								<option value={m}>{m}</option>
							{/each}
						</select>
					</label>
					<button
						type="submit"
						class="btn btn-primary btn-sm"
						disabled={busy || !scope || (expired && !submission?.receipt)}
						data-testid="jobs-enqueue-button"
					>
						{busy ? 'Working...' : submission && !submission.receipt ? 'Retry same submission' : 'Enqueue'}
					</button>
				</div>
				<p class="text-xs text-muted">
				Fence mirror in Redis: <span data-testid="fence-status">{fenceEnabled === null ? 'checking' : fenceEnabled ? 'enabled' : 'not configured'}</span>.
					Retry policy: 3 attempts with linear backoff (250ms x attempt).
				</p>
				{#if temporaryIdentity}
					<p class="text-sm">You are using a temporary identity. Check your submission receipt before disconnecting.</p>
				{/if}
				{#if submission?.receipt}
					<p class="text-sm" data-testid="jobs-receipt">Receipt for job {submission.receipt.taskId}. Deduplication ends {new Date(submission.receipt.dedupExpiresAt).toLocaleString()}.</p>
				{:else if submission}
					<div class="flex flex-wrap gap-2">
						<button class="btn btn-sm" type="button" disabled={busy} onclick={checkReceipt} data-testid="jobs-check-receipt">Check receipt</button>
						{#if expired}
							<button class="btn btn-sm" type="button" disabled={busy} onclick={() => { remember(null); expired = false; lastError = '' }} data-testid="jobs-start-new">Start a new submission</button>
						{/if}
					</div>
				{/if}
				{#if lastError}
					<p class="text-xs text-error" data-testid="jobs-error">{lastError}</p>
				{/if}
			</div>
		</form>

		<div class="card bg-base-100 border border-base-300" data-testid="jobs-list">
			<div class="card-body py-3 space-y-2">
				<!-- Clear all lives with the list it clears, not in the enqueue
				     form, and reports its own failures here rather than into the
				     unrelated form's error slot. -->
				<div class="flex flex-wrap items-baseline justify-between gap-2">
					<h2 class="section-title card-title">Recent tasks{listLoaded ? ` (${list.length})` : ''}</h2>
					<button
						type="button"
						class="btn btn-outline btn-error btn-sm pointer-coarse:min-h-11"
						onclick={handleClear}
						data-testid="jobs-clear-button"
					>
						Clear all
					</button>
				</div>
				{#if clearError}
					<p class="text-xs text-error" data-testid="jobs-clear-error">{clearError}</p>
				{/if}
				{#if !listLoaded}
					<p class="text-sm" role="status">Loading recent tasks...</p>
				{:else if list.length === 0}
					<p class="text-muted text-xs" data-testid="jobs-list-empty">
						No tasks yet. Enqueue one above - try a 10s duration so you have
						time to press Force takeover while it runs.
					</p>
				{:else}
					<ul class="space-y-2 max-h-96 overflow-y-auto pr-1">
						{#each list as job (job.id)}
							<li
								class="border-b border-base-200 pb-2 last:border-0 flex items-start gap-3"
								data-testid="jobs-row"
								data-status={job.status}
							>
								<span class="badge badge-sm {statusColor(job.status)}" data-testid="jobs-row-status">{job.status}</span>
								<div class="flex-1 min-w-0">
									<div class="text-xs flex items-baseline gap-2 flex-wrap">
										<span class="font-mono text-muted text-[10px] truncate">{job.id.slice(0, 8)}</span>
										<span class="text-muted">{summarizeInput(job.input)}</span>
										<!-- The attempt counter is signal, not chrome. -->
										<span class="text-xs">attempt {job.attempts}</span>
										<span class="text-muted text-[10px] ml-auto">{fmtTime(job.updatedAt)}</span>
									</div>
									{#if job.status === 'committed' && job.result}
										<div class="text-[11px] text-muted mt-0.5" data-testid="jobs-row-result">
											ok in {((job.result.finishedAt ?? 0) - (job.createdAt ?? 0))}ms (attempt {job.result.attempt})
										</div>
									{/if}
									{#if job.status === 'failed' && job.error}
										<div class="text-[11px] text-error mt-0.5" data-testid="jobs-row-error">
											{job.error.message ?? JSON.stringify(job.error)}
										</div>
									{/if}
									{#if rowErrors[job.id]}
										<div class="text-[11px] text-error mt-0.5" data-testid="jobs-row-takeover-error">
											{rowErrors[job.id]}
										</div>
									{/if}
								</div>
								{#if job.status === 'running'}
									<button
										class="btn btn-sm btn-warning pointer-coarse:min-h-11 pointer-coarse:min-w-11"
										onclick={() => handleForceTakeover(job.id)}
										data-testid="jobs-row-takeover"
									>
										Force takeover
									</button>
								{/if}
							</li>
						{/each}
					</ul>
				{/if}
			</div>
		</div>

		<aside class="demo-explainer text-sm text-muted leading-relaxed space-y-2">
			<p>
				The page subscribes to <code>demos:jobs:list</code> (the row list, capped at 30) and
				<code>demos:jobs:stats</code> (status counts). Both publish via <code>merge: 'set'</code> -
				every event replaces the value, since the canonical state lives in Postgres and the demo
				doesn't try to track per-row crud events from inside the runner's state machine.
			</p>
			<p>
				Force takeover bumps <code>fence_expires_at</code> back into the past; the runner's
				recovery sweep (<code>recoveryInterval: 2000</code>) reclaims the row and rearms with a
				new fence within ~2s. The original handler's heartbeat
				(<code>heartbeatInterval: 1500</code>) sees the fence drift and aborts via
				<code>ctx.signal</code>. With the Redis fence enabled, abort fires on the next heartbeat
				tick instead of waiting for Postgres time math.
			</p>
			<p>
				Retry policy: handler exceptions trigger up to 3 attempts (linear 250ms backoff). The
				<code>fail-once</code> mode throws on attempt 1 and commits on attempt 2;
				<code>fail-always</code> exhausts retries and lands the row at <code>failed</code>.
			</p>
		</aside>
	{/if}
</div>
