<!--
	CursorOverlay - renders all other users' cursors on the board.

	Uses Canvas 2D instead of SVG for performance. Subscribes imperatively to
	the cursor store, caches the 2D context and viewport dimensions via
	ResizeObserver, viewport-culls off-screen cursors, and blits each visible
	cursor as a single pre-rendered arrow+label sprite bitmap.
-->
<script>
	import { onDestroy } from 'svelte'
	import { cursor } from 'svelte-adapter-uws/plugins/cursor/client'
	import { empty } from 'svelte-realtime/client'
	import { createCursorRenderer } from '$lib/client/cursor-overlay'

	let { topic, userId } = $props()

	// Subscribe to cursor positions. maxAge auto-removes stale entries.
	const cursorStore = $derived(topic ? cursor(topic, { maxAge: 10000 }) : empty)

	const renderer = createCursorRenderer()

	/** @type {HTMLCanvasElement | null} */
	let canvas = null
	/** @type {CanvasRenderingContext2D | null} */
	let ctx = null
	let raf = 0
	let destroyed = false

	/** @type {Map<string, { user: any, data: any }> | null} */
	let latestCursors = null
	/** @type {string | null} */
	let selfKey = null

	let viewW = 0
	let viewH = 0
	let scrollLeft = 0
	let scrollTop = 0

	function draw() {
		raf = 0
		if (!canvas || !ctx) return
		renderer.render(canvas, ctx, {
			cursors: latestCursors,
			selfKey,
			userId,
			viewW,
			viewH,
			scrollLeft,
			scrollTop,
			dpr: window.devicePixelRatio || 1
		})
	}

	function scheduleDraw() {
		if (!destroyed && !raf && canvas && typeof window !== 'undefined') {
			raf = requestAnimationFrame(draw)
		}
	}

	function cancelDraw() {
		if (raf) {
			cancelAnimationFrame(raf)
			raf = 0
		}
	}

	onDestroy(() => {
		destroyed = true
		cancelDraw()
	})

	/**
	 * Bind canvas context, ResizeObserver, and passive scroll tracking without
	 * reading layout properties inside draw().
	 * @param {HTMLCanvasElement} node
	 */
	function attachCanvas(node) {
		canvas = node
		ctx = node.getContext('2d')
		const parent = node.parentElement

		viewW = node.clientWidth
		viewH = node.clientHeight
		scrollLeft = parent?.scrollLeft ?? 0
		scrollTop = parent?.scrollTop ?? 0
		if (scrollLeft || scrollTop) {
			node.style.transform = `translate3d(${scrollLeft}px, ${scrollTop}px, 0)`
		}

		// An absolute inset-0 canvas is anchored at the content origin of the
		// scrolling board. Translate it along with scroll so it always covers
		// the visible box, and repaint with the cached scroll offset.
		const onScroll = () => {
			if (!parent) return
			scrollLeft = parent.scrollLeft
			scrollTop = parent.scrollTop
			node.style.transform = `translate3d(${scrollLeft}px, ${scrollTop}px, 0)`
			scheduleDraw()
		}

		const onResize = () => {
			viewW = node.clientWidth
			viewH = node.clientHeight
			const nextScrollLeft = parent?.scrollLeft ?? 0
			const nextScrollTop = parent?.scrollTop ?? 0
			if (nextScrollLeft !== scrollLeft || nextScrollTop !== scrollTop) {
				scrollLeft = nextScrollLeft
				scrollTop = nextScrollTop
				node.style.transform = `translate3d(${scrollLeft}px, ${scrollTop}px, 0)`
			}
			scheduleDraw()
		}

		parent?.addEventListener('scroll', onScroll, { passive: true })
		window.addEventListener('resize', onResize, { passive: true })

		let ro = null
		if (typeof ResizeObserver !== 'undefined') {
			ro = new ResizeObserver(onResize)
			ro.observe(node)
		}

		scheduleDraw()

		return {
			destroy() {
				parent?.removeEventListener('scroll', onScroll)
				window.removeEventListener('resize', onResize)
				ro?.disconnect()
				cancelDraw()
				if (canvas === node) {
					canvas = null
					ctx = null
				}
			}
		}
	}

	// Imperative subscription: cursor flushes schedule a single non-cancelling
	// rAF instead of tearing down and cancelling a reactive $effect at 120 Hz.
	$effect(() => {
		const store = cursorStore
		latestCursors = null
		selfKey = null
		const unsubMap = store.subscribe((map) => {
			latestCursors = map instanceof Map ? map : null
			scheduleDraw()
		})
		const selfStore = /** @type {any} */ (store)?.self
		const unsubSelf = selfStore && typeof selfStore.subscribe === 'function'
			? selfStore.subscribe((key) => {
				selfKey = typeof key === 'string' ? key : null
				scheduleDraw()
			})
			: null
		return () => {
			unsubMap?.()
			unsubSelf?.()
			latestCursors = null
			selfKey = null
			scheduleDraw()
		}
	})

	// Repaint when local visitor identity confirms or changes without cancelling
	// an already-queued animation frame.
	$effect(() => {
		void userId
		scheduleDraw()
	})
</script>

<!-- pointer-events-none: clicks pass through to the notes/canvas below -->
<canvas
	use:attachCanvas
	data-testid="cursor-overlay"
	class="absolute inset-0 w-full h-full pointer-events-none"
	style:z-index="2147483647"
></canvas>
