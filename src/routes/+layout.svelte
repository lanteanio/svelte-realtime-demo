<!--
	Root layout - wraps every page in the app.

	Renders the top navbar with:
	- App logo/name (links to home)
	- Global online count (hidden on mobile)
	- WebSocket connection status
	- Your identity name
	- Default note color picker (compact menu on mobile)
	- GitHub link
	- Dark/light theme toggle

	On narrow screens the identity name wraps and the online count waits for desktop.
-->
<script>
	import DestructiveDialog from '$lib/components/DestructiveDialog.svelte'
	import '../app.css'
	import { status, failure, revoked } from 'svelte-adapter-uws/client'
	import { onlineCount } from '$lib/gallery-streams'
	import { degradation, health } from 'svelte-realtime/client'
	import { serviceNotice } from '$lib/service-notice'
	import { configureApp } from '$lib/configure-app'
	import { provideVisitorIdentity, sessionHelp } from '$lib/visitor-identity'
	import { myIdentity } from '$live/visitor'
	import { isTemporaryRefusal, refusalDelay } from '$lib/refusal-retry'
	import { browser } from '$app/env'
	import { page } from '$app/state'
	import { onMount } from 'svelte'
	import { Icon, Wifi, WifiOff, Sun, Moon, User, Globe, TriangleExclamationPoint } from '@lucide/svelte'
	import {
		OG_IMAGE_ALT,
		OG_IMAGE_HEIGHT,
		OG_IMAGE_PATH,
		OG_IMAGE_WIDTH,
		SITE_NAME,
		resolveRouteMeta
	} from '$lib/route-meta'

	// Lucide ships no brand icons, so the GitHub link draws the github glyph
	// from Lucide's ISC-licensed set through its generic Icon component.
	/** @type {import('@lucide/svelte').LucideIconNode[]} */
	const githubIcon = [
		['path', { d: 'M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4' }],
		['path', { d: 'M9 18c-4.51 2-5-2-7-2' }]
	]

	// The app-wide options (resume grace, protocol version) and their
	// rationale live in $lib/configure-app.js.
	configureApp()

	let notice = $state.raw({ active: false, text: '' })
	onMount(() => {
		let timer
		const unsubscribe = degradation.subscribe(detail => {
			const next = serviceNotice(notice, detail)
			if (next === notice) return
			clearTimeout(timer)
			notice = next
			if (!next.active) {
				timer = setTimeout(() => { notice = { active: false, text: '' } }, 6000)
			}
		})
		return () => { clearTimeout(timer); unsubscribe() }
	})

	const onlineStatus = onlineCount.status
	let globalCount = $state(/** @type {number | undefined} */ (undefined))
	const hasCount = $derived(typeof globalCount === 'number' && $onlineStatus === 'connected' && $status === 'open')
	const loadingCount = $derived(!hasCount && ($status === 'connecting' || $status === 'open'))
	onMount(() => onlineCount.subscribe(value => { globalCount = value }))

	onMount(() => {
		if (!data.fieldPerformance) return
		let cleanup
		let mounted = true
		void import('$lib/field-performance').then(({ collectFieldPerformance }) => {
			if (mounted) cleanup = collectFieldPerformance(window)
		})
		return () => {
			mounted = false
			cleanup?.()
		}
	})

	let { children, data } = $props()
	// Keep the last display name while reconnecting. Byline and action
	// checks still need the identity of the current socket.
	let lastVisitor = $state(/** @type {(import('$lib/visitor-identity').Visitor & {temporary: boolean}) | null} */ (null))
	let confirmed = $state(false)
	const identity = $derived(lastVisitor ?? data.identity)
	const temporaryIdentity = $derived(lastVisitor?.temporary ?? data.temporaryIdentity)
	provideVisitorIdentity({
		get current() { return identity },
		get temporary() { return temporaryIdentity },
		get confirmed() { return confirmed && !$revoked },
		get sessionHelp() { return sessionHelp(data.temporaryIdentity) }
	})

	onMount(() => {
		let previous
		let version = 0
		let timer

		// Until this answers, the connection is unconfirmed and the pages
		// that need the socket's identity show no peers, so a temporary
		// refusal or a timeout is asked again after its cooldown.
		function confirmVisitor(requestVersion, attempt = 0) {
			myIdentity().then(profile => {
				if (requestVersion !== version) return
				lastVisitor = profile
				confirmed = true
			}).catch(error => {
				if (requestVersion !== version || !isTemporaryRefusal(error)) return
				timer = setTimeout(() => confirmVisitor(requestVersion, attempt + 1), refusalDelay(error, attempt))
			})
		}

		const unsubscribe = status.subscribe(next => {
			// A hidden tab can suspend a still-live socket.
			if (next === 'suspended' || next === previous) return
			previous = next
			clearTimeout(timer)
			version++
			confirmed = false
			if (next === 'open') confirmVisitor(version)
		})
		return () => { version++; clearTimeout(timer); unsubscribe() }
	})

	// --- Default note color ---
	// Named so each swatch can carry its own accessible label; color alone
	// cannot distinguish them for a screen reader.
	const NOTE_COLORS = [
		{ value: '#fef08a', name: 'yellow' },
		{ value: '#bbf7d0', name: 'green' },
		{ value: '#bfdbfe', name: 'blue' },
		{ value: '#fbcfe8', name: 'pink' },
		{ value: '#fed7aa', name: 'orange' },
		{ value: '#e9d5ff', name: 'purple' }
	]

	function readStoredNoteColor() {
		try {
			return (typeof localStorage !== 'undefined' && localStorage.getItem('noteColor')) || NOTE_COLORS[0].value
		} catch {
			return NOTE_COLORS[0].value
		}
	}

	let noteColor = $state(readStoredNoteColor())

	function setNoteColor(color) {
		noteColor = color
		try {
			localStorage.setItem('noteColor', color)
		} catch {
			// Private mode: the choice still applies for this session.
		}
	}

	// --- Theme ---
	// The inline script in src/app.html has already applied the stored
	// choice to <html data-theme> before paint; we read it back rather
	// than re-deriving it, so the toggle starts in the state on screen.
	let isDark = $state(browser && document.documentElement.dataset.theme === 'dark')

	function setTheme(dark) {
		isDark = dark
		const theme = dark ? 'dark' : 'light'
		document.documentElement.dataset.theme = theme
		try {
			localStorage.setItem('theme', theme)
		} catch (error) {
			// Private mode: the choice still applies for this session.
		}
	}

	// The connection reason lives in a tooltip, which does not exist on
	// touch. Tapping the status pins it open so phone users can read why
	// a connection is down.
	let statusPinned = $state(false)

	// --- Connection status ---
	// The five-state status machine plus a failure store
	// with the cause of the latest non-open transition. We map each
	// state to icon + colour + opacity, and render the failure reason
	// in the tooltip when terminal so users know why we are down.
	const StatusIcon = $derived($status === 'failed' || $status === 'disconnected' ? WifiOff : Wifi)
	const statusColor = $derived(
		$status === 'open' || $status === 'suspended' ? 'text-success' :
		$status === 'connecting' || $status === 'disconnected' ? 'text-warning' :
		'text-error'
	)
	const statusOpacity = $derived($status === 'suspended' ? 'opacity-50' : '')
	const networkAtCapacity = $derived($failure?.code === 1013 && $failure?.reason === 'network_connection_limit')
	const statusTooltip = $derived(
		// DRAIN (new in 0.6): the server is doing a graceful rolling update
		// and dispersed this connection's reconnect over a jittered window.
		networkAtCapacity ? 'Network connection limit reached. Retrying.' :
		$failure?.class === 'DRAIN' && $status !== 'open' ? 'Server updating. Reconnecting shortly.' :
		$status === 'open' ? 'Live updates connected' :
		$status === 'failed' ? ($failure?.reason ? `Connection lost: ${$failure.reason}` : 'Connection lost. Reload to reconnect.') :
		$status === 'suspended' ? 'Live updates paused in the background' :
		$status === 'disconnected' ? 'Reconnecting to live updates' :
		'Connecting to live updates'
	)
	const routeMeta = $derived(resolveRouteMeta(page.url.pathname, page.data))
	const canonicalUrl = $derived(`${page.url.origin}${routeMeta.canonicalPath}`)
	const ogImageUrl = $derived(`${page.url.origin}${OG_IMAGE_PATH}`)
	const jsonLd = $derived(
		JSON.stringify({
			'@context': 'https://schema.org',
			'@type': 'WebPage',
			name: routeMeta.title,
			description: routeMeta.description,
			url: canonicalUrl,
			isPartOf: {
				'@type': 'WebApplication',
				name: SITE_NAME,
				applicationCategory: 'DeveloperApplication',
				operatingSystem: 'Any'
			}
		}).replaceAll('<', '\\u003c')
	)
</script>

<svelte:head>
	<title>{routeMeta.title}</title>
	<meta name="description" content={routeMeta.description} />
	<link rel="canonical" href={canonicalUrl} />
	<meta property="og:type" content="website" />
	<meta property="og:site_name" content={SITE_NAME} />
	<meta property="og:title" content={routeMeta.title} />
	<meta property="og:description" content={routeMeta.description} />
	<meta property="og:url" content={canonicalUrl} />
	<meta property="og:image" content={ogImageUrl} />
	<meta property="og:image:width" content={String(OG_IMAGE_WIDTH)} />
	<meta property="og:image:height" content={String(OG_IMAGE_HEIGHT)} />
	<meta property="og:image:alt" content={OG_IMAGE_ALT} />
	<meta name="twitter:card" content="summary_large_image" />
	<meta name="twitter:title" content={routeMeta.title} />
	<meta name="twitter:description" content={routeMeta.description} />
	<meta name="twitter:image" content={ogImageUrl} />
	{@html `<script type="application/ld+json">${jsonLd}</script>`}
</svelte:head>

<div class="min-h-dvh flex flex-col bg-base-100">
	<div class="navbar bg-base-100 border-b border-base-300 px-2 sm:px-4 min-h-0 h-12 shrink-0">
		<!-- Between 640 and 1023 the end cluster outgrows its navbar half
		     and paints over the wordmark; the count and color picker wait
		     for lg, and the wordmark truncates instead of being covered.
		     daisyUI gives both halves a fixed width:50%, which is what let
		     the end cluster spill. The start half absorbs the slack and the
		     end half sizes to its content, so `ms-auto` is load-bearing:
		     w-auto alone would leave the cluster stranded mid-navbar
		     (width:auto beats daisyUI's layered 50%, and .navbar sets no
		     justify-content of its own). -->
		<div class="navbar-start gap-2 min-w-0">
			<a href="/" aria-label="Svelte Realtime Demo" class="flex items-center gap-1.5 sm:gap-2 font-bold text-base sm:text-lg min-w-0">
				<img src="/Svelte_Logo.svg" alt="svelte-realtime" width="32" height="32" />
				<span class="hidden sm:inline truncate">Svelte Realtime Demo</span>
				<span class="hidden min-[420px]:inline sm:hidden">Demo</span>
			</a>
		</div>

		<div class="navbar-end flex items-center gap-1.5 sm:gap-3 shrink-0 w-auto grow-0 ms-auto">
			<!-- Global online count (wide desktop only) -->
			{#if hasCount}
				<div class="hidden lg:flex items-center gap-1 text-xs text-muted">
					<Globe size={13} />
					<span>{globalCount} online</span>
				</div>
			{/if}
			<span class="hidden lg:flex text-xs text-muted" role="status" class:sr-only={!loadingCount}>
				{#if $status === 'open' && $onlineStatus === 'error'}
					Presence unavailable
				{:else if loadingCount}
					<span class="flex items-center gap-1 whitespace-nowrap" data-testid="online-loading">
						<span class="loading loading-spinner loading-xs" aria-hidden="true"></span> Loading presence...
					</span>
				{/if}
			</span>

			<!-- Connection status -->
			<button
				type="button"
				class="tooltip tooltip-bottom btn btn-ghost btn-sm btn-square hover:bg-base-300"
				class:tooltip-open={statusPinned}
				data-tip={statusTooltip}
				aria-label="Connection status: {statusTooltip}"
				onclick={() => (statusPinned = !statusPinned)}
				onblur={() => (statusPinned = false)}
			>
				{#if $status === 'connecting'}
					<span class="loading loading-spinner loading-xs" aria-hidden="true"></span>
				{:else}
					<StatusIcon size={16} class="{statusColor} {statusOpacity}" />
				{/if}
			</button>

			<!-- Identity -->
			{#if identity}
				<div class="flex items-center gap-1 text-sm" data-testid="navbar-identity">
					{#if $revoked}
						<User size={14} class="shrink-0" />
						<span>Visitor</span>
					{:else}
						<User size={14} class="shrink-0" style="color: {identity.color}" />
						<span class="font-medium max-w-24 break-words leading-tight sm:max-w-none" data-testid="visitor-name">{identity.name}</span>
					{/if}
				</div>

				<!-- Note color picker (wide desktop only) -->
				<div class="hidden lg:flex flex-col items-center gap-0.5" role="group" aria-label="Personal default note color">
					<span class="text-xs font-semibold leading-none text-muted">Default note color</span>
					<div class="flex items-center gap-1">
					{#each NOTE_COLORS as color}
						<button
							type="button"
							class="w-6 h-6 shrink-0 rounded-full border-2 transition-transform hover:scale-110"
							class:border-primary={noteColor === color.value}
							class:border-base-300={noteColor !== color.value}
							style:background={color.value}
							title={color.name}
							aria-label="Set default note color: {color.name}"
							aria-pressed={noteColor === color.value}
							onclick={() => setNoteColor(color.value)}
						></button>
					{/each}
					</div>
				</div>
				<details class="dropdown dropdown-end lg:hidden">
					<summary class="btn btn-ghost btn-sm btn-square list-none" aria-label="Default note color">
						<span class="size-5 rounded-full border border-base-content/30" style:background={noteColor}></span>
					</summary>
					<ul class="dropdown-content z-50 grid w-max grid-cols-[repeat(3,max-content)] gap-1 rounded-box border border-base-300 bg-base-100 p-2 shadow-lg">
						<li class="col-span-3 whitespace-nowrap px-1 text-xs text-muted">Default note color</li>
						{#each NOTE_COLORS as color}
							<li>
								<button
									type="button"
									class="btn btn-ghost btn-square"
									aria-label="Set default note color: {color.name}"
									aria-pressed={noteColor === color.value}
									onclick={() => setNoteColor(color.value)}
								>
									<span class="size-6 rounded-full border border-base-content/30" style:background={color.value}></span>
								</button>
							</li>
						{/each}
					</ul>
				</details>
			{/if}

			<!-- GitHub -->
			<a href="https://github.com/lanteanio/svelte-realtime-demo" target="_blank" rel="noopener" class="btn btn-ghost btn-sm btn-square hover:bg-base-300" aria-label="GitHub repository">
				<Icon iconNode={githubIcon} size={16} />
			</a>

			<!-- Theme toggle. The theme-controller class keeps daisyUI's own
			     instant swap; the change handler is what makes the choice
			     outlive the tab (see the bootstrap in src/app.html). -->
			<label class="swap btn btn-ghost btn-sm btn-square hover:bg-base-300">
				<input
					type="checkbox"
					class="theme-controller"
					value="dark"
					checked={isDark}
					aria-label="Toggle dark mode"
					onchange={(event) => setTheme(event.currentTarget.checked)}
				/>
				<Sun size={16} class="swap-off" />
				<Moon size={16} class="swap-on" />
			</label>
		</div>
	</div>

	<div role="status" aria-live="polite" aria-atomic="true">
		{#if networkAtCapacity}
			<div class="alert alert-info rounded-none border-x-0 border-t-0 py-2" data-testid="network-connection-refused">
				<span class="text-sm">Your network has reached its live connection limit. This tab will retry automatically. Closing another demo tab can free a slot.</span>
			</div>
		{/if}

		{#if $status === 'suspended'}
			<p class="fixed top-14 end-2 z-40 max-w-[calc(100vw-1rem)] rounded-box border border-base-300 bg-base-200 px-3 py-2 text-sm text-base-content shadow pointer-events-none" data-testid="background-update-status">
				Live updates may be delayed while this tab is in the background.
			</p>
		{/if}
	</div>

	{#if $health === 'outdated'}
		<!-- Sticky for the session: this tab's bundle predates the server's
		     protocol version. The app decides what to do - we prompt, never
		     auto-reload. -->
		<div class="alert alert-info rounded-none border-x-0 border-t-0 py-2" data-testid="outdated-banner">
			<TriangleExclamationPoint size={16} />
			<span class="text-sm">A new version of this app is available.</span>
			<button class="btn btn-xs btn-primary" onclick={() => location.reload()} data-testid="outdated-reload">
				Reload
			</button>
		</div>
	{:else if $health === 'degraded' && !notice.active}
		<div class="alert alert-warning rounded-none border-x-0 border-t-0 py-2" data-degraded="true">
			<TriangleExclamationPoint size={16} />
			<span class="text-sm">Real-time updates paused, reconnecting...</span>
		</div>
	{/if}

	<div id="service-notice" role="status" aria-live="polite" aria-atomic="true"
		data-degraded={notice.active}
		class={notice.text ? `alert ${notice.active ? 'alert-warning' : 'alert-success'} rounded-none border-x-0 border-t-0 py-2 text-sm` : 'sr-only'}
	>{notice.text}</div>

	<div role="status" aria-live="polite" aria-atomic="true">
		{#if temporaryIdentity}
			<div class="alert alert-info rounded-none border-x-0 border-t-0 py-2" data-testid="temporary-identity">
				<span class="text-sm">You're using a temporary identity. Reloading or reconnecting changes your name and may make your visitor-specific data unavailable. You share board and chat limits with other visitors on your network.</span>
			</div>
		{/if}
	</div>

	{@render children()}
</div>
<DestructiveDialog />
