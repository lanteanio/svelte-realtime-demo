import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import { parseAst } from 'vite'
import { computeBackingSize, createCursorRenderer, isCursorVisible } from '../../src/lib/client/cursor-overlay.js'

/**
 * Fake Canvas 2D backing store that emulates browser uint32 truncation on
 * `width`/`height` setters and records transforms, clears, and draw calls.
 */
function makeFakeCanvas() {
	let _width = 0
	let _height = 0
	let widthWrites = 0
	let heightWrites = 0
	let getContextCalls = 0
	const calls = {
		transforms: [],
		clears: [],
		drawImage: [],
		save: 0,
		translate: 0,
		restore: 0,
		fill: 0,
		strokeText: 0,
		fillText: 0
	}
	const ctx = {
		font: '',
		fillStyle: '',
		strokeStyle: '',
		textBaseline: '',
		lineWidth: 1,
		setTransform(a, b, c, d, e, f) { calls.transforms.push([a, b, c, d, e, f]) },
		scale() {},
		clearRect(x, y, w, h) { calls.clears.push({ x, y, w, h, transform: calls.transforms.at(-1) }) },
		measureText(text) { return { width: text.length * 7 } },
		save() { calls.save++ },
		translate() { calls.translate++ },
		restore() { calls.restore++ },
		fill() { calls.fill++ },
		strokeText() { calls.strokeText++ },
		fillText() { calls.fillText++ },
		drawImage(img, x, y, w, h) { calls.drawImage.push({ img, x, y, w, h }) }
	}
	const canvas = {
		get width() { return _width },
		set width(v) {
			widthWrites++
			_width = v >>> 0
		},
		get height() { return _height },
		set height(v) {
			heightWrites++
			_height = v >>> 0
		},
		getContext(kind) {
			assert.equal(kind, '2d')
			getContextCalls++
			return ctx
		}
	}
	return {
		canvas,
		ctx,
		calls,
		get widthWrites() { return widthWrites },
		get heightWrites() { return heightWrites },
		get getContextCalls() { return getContextCalls }
	}
}

function makeRendererHarness(opts = {}) {
	const createdCanvases = []
	let pathsCreated = 0
	const renderer = createCursorRenderer({
		createCanvas() {
			const c = makeFakeCanvas()
			createdCanvases.push(c)
			return c.canvas
		},
		createPath(d) {
			pathsCreated++
			return { d }
		},
		...opts
	})
	return {
		renderer,
		createdCanvases,
		get pathsCreated() { return pathsCreated }
	}
}

test('computeBackingSize returns exact integers for fractional DPR values', () => {
	assert.deepEqual(computeBackingSize(990, 619, 1.25), { width: 1238, height: 774 })
	assert.deepEqual(computeBackingSize(991, 619, 1.5), { width: 1487, height: 929 })
	assert.deepEqual(computeBackingSize(1000, 500, 1.75), { width: 1750, height: 875 })
	assert.deepEqual(computeBackingSize(0, -10, 1.25), { width: 0, height: 0 })
})

test('fractional DPR clears full integer backing store and never reallocates after the first frame', () => {
	const { renderer } = makeRendererHarness()
	const main = makeFakeCanvas()
	const peer = { id: 'peer-1', name: 'Swift Otter', color: '#ef4444' }
	const cursors = new Map([['conn-1', { user: peer, data: { x: 120, y: 80 } }]])

	for (const dpr of [1.25, 1.5, 1.75, 2.25]) {
		const startW = main.widthWrites
		const startH = main.heightWrites
		main.calls.clears.length = 0
		main.calls.drawImage.length = 0
		for (let frame = 0; frame < 60; frame++) {
			renderer.render(main.canvas, main.ctx, {
				cursors,
				selfKey: 'self-conn',
				userId: 'self-user',
				viewW: 991,
				viewH: 619,
				scrollLeft: 0,
				scrollTop: 0,
				dpr
			})
		}
		assert.equal(main.widthWrites - startW, 1, `DPR ${dpr} allocates width exactly once`)
		assert.equal(main.heightWrites - startH, 1, `DPR ${dpr} allocates height exactly once`)
		const expected = computeBackingSize(991, 619, dpr)
		const lastClear = main.calls.clears.at(-1)
		assert.deepEqual(lastClear, { x: 0, y: 0, w: expected.width, h: expected.height, transform: [1, 0, 0, 1, 0, 0] })
		const drawCall = main.calls.drawImage.at(-1)
		assert.equal(drawCall.w * dpr, drawCall.img.width, 'sprite width blits 1:1 in device pixels')
		assert.equal(drawCall.h * dpr, drawCall.img.height, 'sprite height blits 1:1 in device pixels')
	}
	assert.equal(main.getContextCalls, 0)
	assert.equal(main.calls.save, 0)
	assert.equal(main.calls.translate, 0)
	assert.equal(main.calls.restore, 0)
	assert.equal(main.calls.fill, 0)
})

test('off-screen cursors are viewport-culled before sprite allocation and drawImage', () => {
	const { renderer, createdCanvases } = makeRendererHarness()
	const main = makeFakeCanvas()
	const cursors = new Map()
	cursors.set('vis-1', { user: { id: 'u1', name: 'Visible One', color: '#22c55e' }, data: { x: 520, y: 310 } })
	cursors.set('vis-2', { user: { id: 'u2', name: 'Edge Left', color: '#3b82f6' }, data: { x: 370, y: 200 } })
	for (let i = 0; i < 100; i++) {
		cursors.set(`far-${i}`, {
			user: { id: `far-${i}`, name: `Remote ${i}`, color: '#f97316' },
			data: { x: 3000 + i * 50, y: 4000 + i * 30 }
		})
	}
	cursors.set('left-clipped', { user: { id: 'u-left', name: 'Hi', color: '#a855f7' }, data: { x: 250, y: 200 } })

	const drawn = renderer.render(main.canvas, main.ctx, {
		cursors,
		selfKey: 'self-conn',
		userId: 'self-user',
		viewW: 800,
		viewH: 600,
		scrollLeft: 400,
		scrollTop: 100,
		dpr: 1.5
	})

	assert.equal(drawn, 2)
	assert.equal(main.calls.drawImage.length, 2)
	assert.equal(createdCanvases.length, 4)

	main.calls.drawImage.length = 0
	const scrolledDrawn = renderer.render(main.canvas, main.ctx, {
		cursors,
		selfKey: 'self-conn',
		userId: 'self-user',
		viewW: 800,
		viewH: 600,
		scrollLeft: 2950,
		scrollTop: 3950,
		dpr: 1.5
	})
	assert.ok(scrolledDrawn > 0 && scrolledDrawn < 100, `expected partial cluster visible, got ${scrolledDrawn}`)
})

test('sprite WeakMap caches per-user bitmaps and invalidates on DPR or in-place metadata change', () => {
	const { renderer, createdCanvases } = makeRendererHarness()
	const user = { id: 'u1', name: 'Cosmic Fox', color: '#ef4444' }

	const s1 = renderer.getSprite(user, 1.25)
	const s2 = renderer.getSprite(user, 1.25)
	assert.equal(s1, s2)
	assert.equal(createdCanvases.length, 2)
	assert.equal(Number.isInteger(s1.canvas.width), true)
	assert.equal(Number.isInteger(s1.canvas.height), true)
	assert.equal(s1.canvas.width, Math.round(s1.width * 1.25))
	assert.equal(s1.canvas.height, Math.round(s1.height * 1.25))
	assert.equal(s1.drawWidth, s1.canvas.width / 1.25)
	assert.equal(s1.drawHeight, s1.canvas.height / 1.25)

	// In-place user.name mutation invalidates the WeakMap entry.
	user.name = 'Renamed Fox'
	const sRenamed = renderer.getSprite(user, 1.25)
	assert.notEqual(sRenamed, s1)
	assert.equal(sRenamed.name, 'Renamed Fox')

	// In-place user.color mutation invalidates the WeakMap entry.
	user.color = '#22c55e'
	const sRecolored = renderer.getSprite(user, 1.25)
	assert.notEqual(sRecolored, sRenamed)
	assert.equal(sRecolored.color, '#22c55e')

	// Changing DPR re-rasterizes at the new scale and clears stale DPR fallback entries.
	const s3 = renderer.getSprite(user, 2)
	assert.notEqual(s3, sRecolored)
	assert.equal(s3.dpr, 2)
	assert.equal(s3.canvas.width, Math.round(s3.width * 2))
	assert.equal(renderer.fallbackCacheSize, 1)

	// Recreated user object with identical name/color at same DPR reuses cached sprite.
	const s4 = renderer.getSprite({ id: 'u1', name: 'Renamed Fox', color: '#22c55e' }, 2)
	assert.equal(s4, s3)
})

test('self exclusion skips by cursorStore.self key and userId, and blocks flash while userId is null', () => {
	const { renderer } = makeRendererHarness()
	const main = makeFakeCanvas()
	const cursors = new Map([
		['conn-self', { user: { id: 'u-self', name: 'Self', color: '#ef4444' }, data: { x: 50, y: 50 } }],
		['conn-self-tab2', { user: { id: 'u-self', name: 'Self', color: '#ef4444' }, data: { x: 80, y: 80 } }],
		['conn-peer', { user: { id: 'u-peer', name: 'Peer', color: '#22c55e' }, data: { x: 150, y: 150 } }],
		['conn-bad', { user: { id: 'u-bad', name: 'Bad', color: '#000000' }, data: { x: NaN, y: 10 } }]
	])

	// Before either selfKey or userId is known, nothing is painted.
	assert.equal(renderer.render(main.canvas, main.ctx, {
		cursors, selfKey: null, userId: null, viewW: 800, viewH: 600, scrollLeft: 0, scrollTop: 0, dpr: 1
	}), 0)

	// Explicit userId: null (unconfirmed visitor identity) suppresses drawing even after selfKey arrives.
	assert.equal(renderer.render(main.canvas, main.ctx, {
		cursors, selfKey: 'conn-self', userId: null, viewW: 800, viewH: 600, scrollLeft: 0, scrollTop: 0, dpr: 1
	}), 0)

	// Omitted userId (undefined) relies on selfKey alone and skips conn-self.
	assert.equal(renderer.render(main.canvas, main.ctx, {
		cursors, selfKey: 'conn-self', userId: undefined, viewW: 800, viewH: 600, scrollLeft: 0, scrollTop: 0, dpr: 1
	}), 2)

	// Confirmed userId + selfKey skips both own connections and draws only conn-peer.
	main.calls.drawImage.length = 0
	assert.equal(renderer.render(main.canvas, main.ctx, {
		cursors, selfKey: 'conn-self', userId: 'u-self', viewW: 800, viewH: 600, scrollLeft: 0, scrollTop: 0, dpr: 1
	}), 1)
	assert.equal(main.calls.drawImage[0].x, 150)
	assert.equal(main.calls.drawImage[0].y, 150)

	// Clearing when last cursor leaves.
	const clearBefore = main.calls.clears.length
	assert.equal(renderer.render(main.canvas, main.ctx, {
		cursors: new Map(), selfKey: 'conn-self', userId: 'u-self', viewW: 800, viewH: 600, scrollLeft: 0, scrollTop: 0, dpr: 1
	}), 0)
	assert.equal(main.calls.clears.length, clearBefore + 1)
})

test('CursorOverlay schedules one non-cancelling rAF across burst updates and cancels via real teardown paths', () => {
	const source = readFileSync(new URL('../../src/lib/components/CursorOverlay.svelte', import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1]
	const nodes = (/** @type {any} */ (parseAst(source))).body

	let nextRafId = 1
	const pendingRafs = new Map()
	let cancelCalls = 0
	let renderCalls = 0
	/** @type {((v: any) => void) | null} */
	let mapListener = null
	/** @type {((v: any) => void) | null} */
	let selfListener = null
	/** @type {(() => void)[]} */
	const destroyHooks = []
	const windowListeners = new Map()
	const parentListeners = new Map()
	let roDisconnected = false
	/** @type {(() => void) | null} */
	let roCallback = null

	const parentEl = {
		scrollLeft: 0,
		scrollTop: 0,
		addEventListener(type, fn) { parentListeners.set(type, fn) },
		removeEventListener(type, fn) { if (parentListeners.get(type) === fn) parentListeners.delete(type) }
	}
	const canvasNode = {
		clientWidth: 800,
		clientHeight: 600,
		parentElement: parentEl,
		style: { transform: '' },
		getContext() { return {} }
	}

	const context = {
		window: {
			devicePixelRatio: 1.25,
			addEventListener(type, fn) { windowListeners.set(type, fn) },
			removeEventListener(type, fn) { if (windowListeners.get(type) === fn) windowListeners.delete(type) }
		},
		ResizeObserver: class {
			constructor(cb) { roCallback = cb }
			observe() {}
			disconnect() { roDisconnected = true }
		},
		Map,
		canvas: null,
		ctx: null,
		raf: 0,
		destroyed: false,
		latestCursors: null,
		selfKey: null,
		userId: 'u-self',
		viewW: 0,
		viewH: 0,
		scrollLeft: 0,
		scrollTop: 0,
		renderer: { render: () => { renderCalls++; return 1 } },
		onDestroy(fn) { destroyHooks.push(fn) },
		requestAnimationFrame(cb) {
			const id = nextRafId++
			pendingRafs.set(id, cb)
			return id
		},
		cancelAnimationFrame(id) {
			cancelCalls++
			pendingRafs.delete(id)
		},
		cursorStore: {
			subscribe(fn) {
				mapListener = fn
				fn(new Map())
				return () => { mapListener = null }
			},
			self: {
				subscribe(fn) {
					selfListener = fn
					fn('self-key')
					return () => { selfListener = null }
				}
			}
		}
	}

	const scope = vm.createContext(context)
	for (const fnName of ['draw', 'scheduleDraw', 'cancelDraw', 'attachCanvas']) {
		const fn = nodes.find((n) => n.type === 'FunctionDeclaration' && n.id.name === fnName)
		assert.ok(fn, `CursorOverlay declares ${fnName}`)
		vm.runInContext(source.slice(fn.start, fn.end), scope)
	}

	// Register the real onDestroy hook from CursorOverlay.svelte.
	const onDestroyStmt = nodes.find((n) => n.type === 'ExpressionStatement' && n.expression.callee?.name === 'onDestroy')
	assert.ok(onDestroyStmt, 'CursorOverlay registers onDestroy')
	vm.runInContext(source.slice(onDestroyStmt.start, onDestroyStmt.end), scope)

	const action = scope.attachCanvas(canvasNode)
	const subEffect = nodes.find((n) =>
		n.type === 'ExpressionStatement' &&
		n.expression.callee?.name === '$effect' &&
		source.slice(n.start, n.end).includes('store.subscribe')
	)
	const userEffect = nodes.find((n) =>
		n.type === 'ExpressionStatement' &&
		n.expression.callee?.name === '$effect' &&
		source.slice(n.start, n.end).includes('void userId')
	)
	assert.ok(subEffect && userEffect)

	const cleanupSub = vm.runInContext(`(${source.slice(subEffect.expression.arguments[0].start, subEffect.expression.arguments[0].end)})()`, scope)
	const userCleanup = vm.runInContext(`(${source.slice(userEffect.expression.arguments[0].start, userEffect.expression.arguments[0].end)})()`, scope)
	assert.equal(userCleanup, undefined, 'userId $effect must not return a rAF-cancelling cleanup')
	assert.ok(mapListener && selfListener)

	// Burst 10 updates before a single vsync fires: keeps the single queued rAF without cancelling.
	for (let i = 0; i < 10; i++) {
		mapListener(new Map([['p1', { user: { id: 'p1', name: 'A', color: '#fff' }, data: { x: i, y: i } }]]))
	}
	selfListener('self-key')
	assert.equal(pendingRafs.size, 1)
	assert.equal(cancelCalls, 0)

	// Resize clamping scrollLeft/scrollTop updates transform immediately.
	parentEl.scrollLeft = 40
	parentEl.scrollTop = 25
	assert.ok(roCallback)
	roCallback()
	assert.equal(canvasNode.style.transform, 'translate3d(40px, 25px, 0)')

	// Flush the single animation frame.
	const [[id, cb]] = [...pendingRafs]
	pendingRafs.delete(id)
	cb()
	assert.equal(renderCalls, 1)
	assert.equal(scope.raf, 0)

	// Test attachCanvas.destroy() cancels a pending rAF and removes observers/listeners.
	mapListener(new Map())
	assert.equal(pendingRafs.size, 1)
	action.destroy()
	assert.equal(cancelCalls, 1)
	assert.equal(pendingRafs.size, 0)
	assert.equal(roDisconnected, true)
	assert.equal(windowListeners.size, 0)
	assert.equal(parentListeners.size, 0)

	// Re-attach and verify the real onDestroy callback cancels a pending rAF and blocks post-unmount rescheduling.
	scope.attachCanvas(canvasNode)
	assert.equal(pendingRafs.size, 1)
	for (const fn of destroyHooks) fn()
	assert.equal(cancelCalls, 2)
	assert.equal(pendingRafs.size, 0)
	cleanupSub()
	assert.equal(pendingRafs.size, 0, 'subscription teardown after onDestroy must not schedule a new rAF')
})

test('Canvas drops $state from canvasEl, tracks geometry/viewport without wsStatus race, and resets on topic null', () => {
	const source = readFileSync(new URL('../../src/lib/components/Canvas.svelte', import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1]
	const nodes = (/** @type {any} */ (parseAst(source))).body
	const canvasDecl = nodes
		.flatMap((n) => n.type === 'VariableDeclaration' ? n.declarations : [])
		.find((d) => d.id.name === 'canvasEl')
	assert.ok(canvasDecl, 'Canvas declares canvasEl')
	assert.equal(canvasDecl.init, null, 'canvasEl must not be wrapped in $state()')
	assert.equal(source.includes('wsStatus'), false, 'Canvas must not bypass board participation via wsStatus')

	const reported = []
	const viewports = []
	const moves = []
	const windowListeners = new Map()
	const nodeListeners = new Map()
	let roDisconnected = false
	/** @type {(() => void) | null} */
	let roCallback = null

	const domNode = {
		clientWidth: 1024,
		clientHeight: 768,
		scrollLeft: 120.4,
		scrollTop: 45.6,
		getBoundingClientRect: () => ({ left: 10, top: 20 }),
		addEventListener(type, fn) { nodeListeners.set(type, fn) },
		removeEventListener(type, fn) { if (nodeListeners.get(type) === fn) nodeListeners.delete(type) }
	}

	const scope = vm.createContext({
		topic: 'board:alpha',
		onviewport: (bounds) => viewports.push({ ...bounds }),
		canvasEl: undefined,
		rectLeft: 0,
		rectTop: 0,
		scrollLeft: 0,
		scrollTop: 0,
		viewW: 0,
		viewH: 0,
		rectReady: false,
		lastSentTopic: null,
		lastSentX: NaN,
		lastSentY: NaN,
		lastViewportTopic: null,
		lastViewportX: NaN,
		lastViewportY: NaN,
		lastViewportW: NaN,
		lastViewportH: NaN,
		Math,
		window: {
			addEventListener(type, fn) { windowListeners.set(type, fn) },
			removeEventListener(type, fn) { if (windowListeners.get(type) === fn) windowListeners.delete(type) }
		},
		ResizeObserver: class {
			constructor(cb) { roCallback = cb }
			observe() {}
			disconnect() { roDisconnected = true }
		},
		moveCursor: (t, pos) => moves.push({ t, pos: { x: pos.x, y: pos.y } }),
		reportViewport: (t, rect) => reported.push({ t, rect: { x: rect.x, y: rect.y, w: rect.w, h: rect.h, zoom: rect.zoom } })
	})
	for (const fnName of ['syncRect', 'pushViewport', 'trackCanvas', 'onPointerMove']) {
		const fn = nodes.find((n) => n.type === 'FunctionDeclaration' && n.id.name === fnName)
		assert.ok(fn, `Canvas declares ${fnName}`)
		vm.runInContext(source.slice(fn.start, fn.end), scope)
	}
	const topicEffect = nodes.find((n) => n.type === 'ExpressionStatement' && n.expression.callee?.name === '$effect')
	assert.ok(topicEffect, 'Canvas declares topic $effect')
	const runTopicEffect = () => vm.runInContext(`(${source.slice(topicEffect.expression.arguments[0].start, topicEffect.expression.arguments[0].end)})()`, scope)

	const action = scope.trackCanvas(domNode)
	assert.deepEqual(reported, [{ t: 'board:alpha', rect: { x: 120, y: 46, w: 1024, h: 768, zoom: 1 } }])

	// Unchanged viewport is skipped.
	scope.pushViewport(false)
	assert.equal(reported.length, 1)

	// Scroll updates scrollLeft/scrollTop and reports new viewport.
	domNode.scrollLeft = 200
	domNode.scrollTop = 90
	nodeListeners.get('scroll')()
	assert.deepEqual(reported.at(-1), { t: 'board:alpha', rect: { x: 200, y: 90, w: 1024, h: 768, zoom: 1 } })

	// ResizeObserver updates dimensions and reports new viewport.
	domNode.clientWidth = 1280
	assert.ok(roCallback)
	roCallback()
	assert.deepEqual(reported.at(-1), { t: 'board:alpha', rect: { x: 200, y: 90, w: 1280, h: 768, zoom: 1 } })

	// Same-board reconnect (topic -> null -> same topic) re-sends identical pointer coords and viewport.
	scope.onPointerMove({ clientX: 50, clientY: 60 })
	scope.onPointerMove({ clientX: 50, clientY: 60 })
	assert.equal(moves.length, 1)

	scope.topic = null
	runTopicEffect()
	const beforeReconnectReports = reported.length
	domNode.scrollLeft = 430
	nodeListeners.get('scroll')()
	assert.deepEqual(viewports.at(-1), { x: 430, y: 90, w: 1280, h: 768 })
	assert.equal(reported.length, beforeReconnectReports)
	scope.topic = 'board:alpha'
	runTopicEffect()
	assert.equal(reported.length, beforeReconnectReports + 1, 'reconnect re-reports viewport once acknowledged')
	scope.onPointerMove({ clientX: 50, clientY: 60 })
	assert.equal(moves.length, 2, 'reconnect re-sends pointer even at identical coords')

	action.destroy()
	assert.equal(roDisconnected, true)
	assert.equal(nodeListeners.size, 0)
	assert.equal(windowListeners.size, 0)
})

test('isCursorVisible respects viewport boundaries', () => {
	assert.equal(isCursorVisible(100, 100, 800, 600, 100), true)
	assert.equal(isCursorVisible(805, 100, 800, 600, 100), false)
	assert.equal(isCursorVisible(100, 605, 800, 600, 100), false)
	assert.equal(isCursorVisible(100, -30, 800, 600, 100), false)
	assert.equal(isCursorVisible(-120, 100, 800, 600, 100), false)
	assert.equal(isCursorVisible(-80, 100, 800, 600, 100), true)
})
