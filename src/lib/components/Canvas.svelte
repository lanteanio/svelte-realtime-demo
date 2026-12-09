<!--
	Canvas - the board area where notes live.

	On desktop: notes are positioned absolutely, scrollbars appear
	if notes go beyond the viewport.
	On mobile: two-finger pan to scroll, one-finger on note to drag.

	Also handles:
	1. Pointer tracking for cursor sharing (onPointerMove)
	2. Viewport reporting for server-side cursor culling (reportViewport)
	3. Double-click/tap to create notes (ondblclick, passed from parent)
-->
<script>
	// Adapter's `move()` helper sends the direct `{type:'cursor', topic, data}`
	// wire frame -- no RPC id, no pending-promise map entry, no timeout timer,
	// no devtools/dedup overhead. Internal rAF coalescing collapses native
	// pointermove storms (500-1000Hz on high-poll-rate mice) into at most one
	// send per repaint. Server picks it up via the cursor extension's
	// hooks.message dispatch wired in hooks.ws.js (onUnhandled).
	import { move as moveCursor, reportViewport } from 'svelte-adapter-uws/plugins/cursor/client'

	let { children, background, topic, ondblclick, onkeydown, onviewport, noteCount = 0 } = $props()

	/** @type {HTMLDivElement | undefined} */
	let canvasEl
	let rectLeft = 0
	let rectTop = 0
	let scrollLeft = 0
	let scrollTop = 0
	let viewW = 0
	let viewH = 0
	let rectReady = false

	/** @type {string | null} */
	let lastSentTopic = null
	let lastSentX = NaN
	let lastSentY = NaN

	/** @type {string | null} */
	let lastViewportTopic = null
	let lastViewportX = NaN
	let lastViewportY = NaN
	let lastViewportW = NaN
	let lastViewportH = NaN

	// The canvas background is a board setting, not a theme token, so the
	// empty-state hint must contrast with IT rather than inherit the theme's
	// base-content (near-white on dark, invisible on the default light canvas).
	// The hint is 18px at normal weight, so WCAG AA wants 4.5:1, not the 3:1
	// large-text bar. Measured against the five light board backgrounds, black
	// needs alpha >= 0.545 to clear it; 0.45 lands at ~3.3:1 on all of them.
	const hintColor = $derived.by(() => {
		const m = /^#?([0-9a-f]{6})$/i.exec(background ?? '')
		if (!m) return 'rgba(0, 0, 0, 0.55)'
		const v = parseInt(m[1], 16)
		const luminance = 0.299 * ((v >> 16) & 255) + 0.587 * ((v >> 8) & 255) + 0.114 * (v & 255)
		return luminance > 128 ? 'rgba(0, 0, 0, 0.55)' : 'rgba(255, 255, 255, 0.55)'
	})

	function syncRect() {
		if (!canvasEl) return
		const rect = canvasEl.getBoundingClientRect()
		rectLeft = rect.left
		rectTop = rect.top
		viewW = canvasEl.clientWidth
		viewH = canvasEl.clientHeight
		scrollLeft = canvasEl.scrollLeft
		scrollTop = canvasEl.scrollTop
		rectReady = true
	}

	function pushViewport(force = false) {
		if (!(viewW > 0 && viewH > 0)) return
		const x = Math.round(scrollLeft)
		const y = Math.round(scrollTop)
		const w = Math.round(viewW)
		const h = Math.round(viewH)
		if (
			!force &&
			topic === lastViewportTopic &&
			x === lastViewportX &&
			y === lastViewportY &&
			w === lastViewportW &&
			h === lastViewportH
		) {
			return
		}
		lastViewportTopic = topic
		lastViewportX = x
		lastViewportY = y
		lastViewportW = w
		lastViewportH = h
		onviewport?.({ x, y, w, h })
		if (topic) reportViewport(topic, { x, y, w, h, zoom: 1 })
	}

	/** @param {HTMLDivElement} node */
	function trackCanvas(node) {
		canvasEl = node
		syncRect()
		pushViewport(true)

		const onScroll = () => {
			scrollLeft = node.scrollLeft
			scrollTop = node.scrollTop
			pushViewport()
		}

		const onLayoutChange = () => {
			syncRect()
			pushViewport()
		}

		node.addEventListener('scroll', onScroll, { passive: true })
		window.addEventListener('resize', onLayoutChange, { passive: true })
		window.addEventListener('scroll', onLayoutChange, { passive: true })

		let ro = null
		if (typeof ResizeObserver !== 'undefined') {
			ro = new ResizeObserver(onLayoutChange)
			ro.observe(node)
		}

		return {
			destroy() {
				node.removeEventListener('scroll', onScroll)
				window.removeEventListener('resize', onLayoutChange)
				window.removeEventListener('scroll', onLayoutChange)
				ro?.disconnect()
				if (canvasEl === node) canvasEl = undefined
				rectReady = false
			}
		}
	}

	$effect(() => {
		if (!topic) {
			lastSentTopic = null
			lastViewportTopic = null
			return
		}
		if (canvasEl && !rectReady) syncRect()
		pushViewport(true)
	})

	function onPointerEnter() {
		if (!canvasEl) return
		syncRect()
	}

	function onPointerMove(e) {
		if (!canvasEl || !topic) return
		if (!rectReady) syncRect()
		const x = Math.round(e.clientX - rectLeft + scrollLeft)
		const y = Math.round(e.clientY - rectTop + scrollTop)
		if (topic === lastSentTopic && x === lastSentX && y === lastSentY) return
		lastSentTopic = topic
		lastSentX = x
		lastSentY = y
		moveCursor(topic, { x, y })
	}
</script>

<!-- A large canvas is a keyboard scroll stop so offscreen notes remain reachable.
     touch-manipulation lets a double-tap create a note without zooming the page. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
	use:trackCanvas
	data-testid="board-canvas"
	role="region"
	aria-label="Board canvas"
	tabindex={noteCount > 100 ? 0 : -1}
	class="relative w-full min-h-0 flex-1 overflow-auto touch-manipulation"
	style:background
	onpointerenter={onPointerEnter}
	onpointermove={onPointerMove}
	{ondblclick}
	{onkeydown}
>
	{#if noteCount === 0}
		<div class="absolute inset-0 flex items-center justify-center pointer-events-none">
			<p class="text-lg select-none" style:color={hintColor}><span class="pointer-coarse:hidden">Double-click</span><span class="hidden pointer-coarse:inline">Double-tap</span> anywhere to add a note</p>
		</div>
	{/if}

	{@render children?.()}
</div>
