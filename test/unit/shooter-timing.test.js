import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import { parseAst } from 'vite'

function page() {
	const source = readFileSync(new URL('../../src/routes/demos/shooter/+page.svelte', import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1]
	const nodes = (/** @type {any} */ (parseAst(source))).body
	const functions = ['scheduleFire', 'schedule', 'addFlash', 'addSpark', 'addClickRing'].map(name =>
		nodes.find(node => node.type === 'FunctionDeclaration' && node.id.name === name))
	const pending = nodes.find(node => node.type === 'VariableDeclaration' && node.declarations[0].id.name === 'pendingTimers')
	const effect = nodes.find((node) => node.type === 'ExpressionStatement' && node.expression.type === 'CallExpression' && node.expression.callee.name === '$effect' && source.slice(node.start, node.end).includes('view.destroy'))
	let serverNow = 1000
	let nextTimer = 0
	const timers = new Map()
	const shots = []
	let dispose
	const context = vm.createContext({
		view: { local: { x: 10, y: 20 }, now: () => serverNow, shoot: (...args) => shots.push(args), destroy() {} },
		lagMs: 300, shotsFired: 0, SHOT_MAX_DIST: 700, fxId: 0, flashes: [], sparks: [], clickRings: [],
		setTimeout: (callback) => { timers.set(++nextTimer, callback); return nextTimer },
		clearTimeout: (id) => timers.delete(id),
		$effect: (callback) => { dispose = callback() }
	})
	vm.runInContext([pending, ...functions, effect].map((node) => source.slice(node.start, node.end)).join('\n'), context)
	return {
		context, shots, timers, dispose: () => dispose(),
		advance: (now) => { serverNow = now; for (const [id, callback] of [...timers]) { timers.delete(id); callback() } }
	}
}

test('a delayed shot keeps the server-clock instant captured when aimed', () => {
	const p = page()
	p.context.scheduleFire(0.5)
	assert.equal(p.shots.length, 0)
	p.advance(1300)
	assert.equal(p.shots.length, 1)
	assert.equal(p.shots[0][0].angle, 0.5)
	assert.equal(p.shots[0][1]?.rt, 1000)
})

test('leaving the shooter cancels delayed shots before they reach the transport', () => {
	const p = page()
	p.context.scheduleFire(0.5)
	p.context.scheduleFire(1.5)
	p.dispose()
	p.advance(1300)
	assert.equal(p.shots.length, 0)
})

test('leaving the shooter cancels each visual expiry along with queued shots', () => {
	const p = page()
	p.context.addFlash(0.5)
	p.context.addSpark({ x: 10, y: 15 })
	p.context.addClickRing(30, 40)
	p.context.scheduleFire(0.5)
	assert.equal(p.timers.size, 4)
	p.dispose()
	assert.equal(p.timers.size, 0)
})
