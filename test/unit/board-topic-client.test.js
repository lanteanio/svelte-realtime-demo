import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import { parseAst } from 'vite'
import { isTemporaryRefusal, refusalDelay } from '../../src/lib/refusal-retry.js'

function component(name) {
	const source = readFileSync(new URL(`../../src/lib/components/${name}.svelte`, import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1]
	const nodes = (/** @type {any} */ (parseAst(source))).body
	return {
		source,
		nodes,
		initializer(variable, context) {
			const declaration = nodes.flatMap((node) => node.type === 'VariableDeclaration' ? node.declarations : []).find((node) => node.id.name === variable)
			assert.ok(declaration, `${name} declares ${variable}`)
			return vm.runInNewContext(`(${source.slice(declaration.init.start, declaration.init.end)})`, { $derived: (value) => value, ...context })
		},
		functions(names, context) {
			const scope = vm.createContext(context)
			for (const fnName of names) {
				const fn = nodes.find((node) => node.type === 'FunctionDeclaration' && node.id.name === fnName)
				assert.ok(fn, `${name} declares ${fnName}`)
				vm.runInContext(source.slice(fn.start, fn.end), scope)
			}
			return scope
		}
	}
}

for (const [name, store, plugin] of [['PresenceBar', 'presenceStore', 'presence'], ['CursorOverlay', 'cursorStore', 'cursor']]) {
	test(`${name} opens only the acknowledged canonical topic`, () => {
		const requests = []
		const empty = {}
		const page = component(name)
		const context = { boardId: 'board-id', topic: null, empty, [plugin]: (topic) => { requests.push(topic); return topic } }
		assert.equal(page.initializer(store, context), empty)
		assert.deepEqual(requests, [])
		context.topic = '@t/acme/board:board-id'
		assert.equal(page.initializer(store, context), context.topic)
		assert.deepEqual(requests, [context.topic])
	})
}

test('the cursor overlay tolerates the unacknowledged empty store without throwing or cancelling rAF', () => {
	const overlay = component('CursorOverlay')
	const subscribeEffect = overlay.nodes.find((node) =>
		node.type === 'ExpressionStatement' &&
		node.expression.callee?.name === '$effect' &&
		overlay.source.slice(node.start, node.end).includes('store.subscribe')
	)
	assert.ok(subscribeEffect, 'CursorOverlay subscribes imperatively to cursorStore')
	const callback = subscribeEffect.expression.arguments[0]
	let scheduled = 0
	const empty = {
		subscribe(fn) {
			fn(undefined)
			return () => {}
		}
	}
	const context = {
		cursorStore: empty,
		latestCursors: null,
		selfKey: null,
		Map,
		scheduleDraw: () => { scheduled++ }
	}
	const cleanup = vm.runInNewContext(`(${overlay.source.slice(callback.start, callback.end)})()`, context)
	assert.equal(context.latestCursors, null)
	assert.equal(context.selfKey, null)
	assert.equal(scheduled, 1)
	cleanup()
	assert.equal(context.latestCursors, null)
})

function canvas() {
	const moves = []
	let rectReads = 0
	const context = {
		boardId: 'board-id',
		topic: null,
		canvasEl: {
			getBoundingClientRect: () => {
				rectReads++
				return { left: 10, top: 20 }
			},
			clientWidth: 800,
			clientHeight: 600,
			scrollLeft: 30,
			scrollTop: 40
		},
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
		Math,
		moveCursor: (topic, position) => moves.push({ topic, position })
	}
	const scope = component('Canvas').functions(['syncRect', 'onPointerMove'], context)
	return {
		context: scope,
		moves,
		get rectReads() { return rectReads },
		fire: (clientX = 110, clientY = 220) => scope.onPointerMove({ clientX, clientY })
	}
}

test('the board canvas sends nothing before participation is acknowledged', () => {
	const c = canvas()
	c.fire()
	assert.equal(c.moves.length, 0)
	assert.equal(c.rectReads, 0)
})

test('the board canvas sends the current resolved topic through route changes with cached rect, integer rounding, and dedup', () => {
	const c = canvas()
	c.context.topic = '@t/acme/board:first'
	c.fire(110.4, 220.6)
	assert.equal(c.moves.length, 1)
	assert.equal(c.moves[0].topic, c.context.topic)
	assert.equal(c.moves[0].position.x, 130)
	assert.equal(c.moves[0].position.y, 241)
	assert.equal(c.rectReads, 1)

	// Sub-pixel jitter rounding to the same integer coords does not re-read layout or resend.
	c.fire(110.2, 220.8)
	assert.equal(c.moves.length, 1)
	assert.equal(c.rectReads, 1)

	c.context.topic = null
	c.fire(120, 230)
	assert.equal(c.moves.length, 1)

	c.context.topic = '@t/acme/board:second'
	c.fire(110.4, 220.6)
	assert.equal(c.moves.length, 2)
	assert.equal(c.moves[1].topic, c.context.topic)
	assert.equal(c.rectReads, 1)
})

test('a retained participant topic stays unavailable until a fresh attach is connected', () => {
	const source = readFileSync(new URL('../../src/routes/board/[slug]/+page.svelte', import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1]
	const nodes = (/** @type {any} */ (parseAst(source))).body
	const declaration = nodes.flatMap((node) => node.type === 'VariableDeclaration' ? node.declarations : []).find((node) => node.id.name === 'boardTopic')
	assert.ok(declaration, 'the board page owns an acknowledged topic gate')
	const expression = source.slice(declaration.init.start, declaration.init.end)
	const context = {
		$derived: (value) => value, participant: { topic: 'board:retained' },
		$participationStatus: 'loading', $wsStatus: 'open', notesMayBeStale: false
	}
	for (const status of ['loading', 'reconnecting', 'error']) {
		context.$participationStatus = status
		assert.equal(vm.runInNewContext(expression, context), null, status)
	}
	context.$participationStatus = 'connected'
	context.notesMayBeStale = true
	assert.equal(vm.runInNewContext(expression, context), null)
	context.notesMayBeStale = false
	assert.equal(vm.runInNewContext(expression, context), context.participant.topic)
	context.$wsStatus = 'suspended'
	assert.equal(vm.runInNewContext(expression, context), context.participant.topic)
	context.$wsStatus = 'connecting'
	assert.equal(vm.runInNewContext(expression, context), null)
})

function participationRetry(code, retryAfter = undefined) {
	const source = readFileSync(new URL('../../src/routes/board/[slug]/+page.svelte', import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1]
	const nodes = (/** @type {any} */ (parseAst(source))).body
	const effect = nodes.find((node) => node.type === 'ExpressionStatement' && node.expression.callee?.name === '$effect' && source.slice(node.start, node.end).includes('$participationError'))
	assert.ok(effect, 'the page handles failed participation')
	const callback = effect.expression.arguments[0]
	const timers = new Map()
	const context = {
		$participationError: code ? { code, retryAfter } : null, boardId: 'first', participationAttempt: 0,
		$participationStatus: 'error', failedAttempts: 0, isTemporaryRefusal,
		refusalDelay: (error, attempt) => refusalDelay(error, attempt, () => 0.5),
		setTimeout: (callback, delay) => { timers.set(1, { callback, delay }); return 1 },
		clearTimeout: (timer) => timers.delete(timer)
	}
	const cleanup = vm.runInNewContext(`(${source.slice(callback.start, callback.end)})()`, context)
	return { context, timers, cleanup }
}

test('participation backs off after temporary refusals and honors server cooldowns', () => {
	for (const code of [null, 'FORBIDDEN', 'INTERNAL']) assert.equal(participationRetry(code).timers.size, 0)
	for (const code of ['OVERLOADED', 'SERVICE_UNAVAILABLE', 'TIMEOUT', 'REALTIME_UNAVAILABLE']) {
		const retry = participationRetry(code)
		assert.equal(retry.timers.size, 1)
		assert.equal(retry.timers.get(1).delay, 1500)
		retry.timers.get(1).callback()
		assert.equal(retry.context.participationAttempt, 1)
	}
	assert.equal(participationRetry('RATE_LIMITED', 5000).timers.get(1).delay, 5500)
})

test('participation retry is canceled on cleanup and cannot target a later board', () => {
	const retry = participationRetry('OVERLOADED')
	retry.cleanup()
	assert.equal(retry.timers.size, 0)
	assert.equal(retry.context.participationAttempt, 0)
	const moved = participationRetry('OVERLOADED')
	moved.context.boardId = 'second'
	moved.timers.get(1).callback()
	assert.equal(moved.context.participationAttempt, 0)
})
