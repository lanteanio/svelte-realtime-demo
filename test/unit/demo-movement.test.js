import assert from 'node:assert/strict'
import { test } from 'node:test'
import { movementInput } from '../../src/lib/movement-input.js'
import { arenaState } from '../../src/live/demos/arena.shared.js'
import { clientCommandCodec, shooterState } from '../../src/live/demos/shooter-wire.js'

test('movement wakes once per press, drains at 30Hz, and leaves no idle frame', (t) => {
	const frames = new Map()
	let next = 0
	globalThis.requestAnimationFrame = fn => { frames.set(++next, fn); return next }
	globalThis.cancelAnimationFrame = id => { frames.delete(id) }
	t.after(() => {
		Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
		Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
	})
	function tick(time) {
		assert.equal(frames.size, 1)
		const [[id, fn]] = frames
		frames.delete(id)
		fn(time)
	}
	const steps = []
	let stops = 0
	const movement = movementInput((x, y) => steps.push([x, y]), () => { stops++ })
	assert.equal(frames.size, 0)
	movement.press('right')
	movement.press('right')
	movement.press('up')
	tick(2)
	tick(18)
	movement.release('up')
	tick(36)
	movement.release('right')
	assert.equal(frames.size, 0)
	assert.equal(stops, 1)
	movement.press('down')
	tick(110)
	movement.clear()
	assert.equal(frames.size, 0)
	assert.deepEqual(steps, [[1, -1], [1, 0], [0, 1]])
})

test('state frames preserve rendered fields through both initial sync and updates', () => {
	const position = { x: 110.25, y: 120.75 }
	const npc = { ...position, npc: true }
	assert.deepEqual(arenaState.unpack(arenaState.pack({ ...npc, vx: -1, vy: 2 })), npc)
	assert.deepEqual(arenaState.pack(position), position)
	assert.deepEqual(shooterState.pack({ ...position, hp: 3, score: 0 }), { ...position, hp: 3 })
	for (const state of [
		{ ...position, hp: 3, score: 0 },
		{ ...position, hp: 1, score: 97 },
		{ ...npc, hp: 3, score: 0 },
		{ ...npc, hp: 1, score: 42 }
	]) {
		assert.deepEqual(shooterState.unpack(shooterState.pack(state)), state)
		assert.deepEqual(shooterState.unpack(state), state)
	}
})

test('movement and shot commands retain strict field and range checks', () => {
	const move = { type: 'move', dx: -16, dy: 16 }
	assert.deepEqual(clientCommandCodec.unpack(move), move)
	assert.deepEqual(clientCommandCodec.unpack({ angle: 0 }), { angle: 0 })
	assert.deepEqual(clientCommandCodec.unpack(Object.assign(Object.create(null), move)), move)
	for (const invalid of [{ ...move, dx: 17 }, { ...move, dy: Infinity }, { ...move, angle: 1 },
		{ angle: NaN }, { angle: Math.PI + 1 }, { angle: 0, unset: true },
		{ type: 'score' }, Object.assign(Object.create({ dx: 2 }), { type: 'move', dy: 1 })]) {
		assert.throws(() => clientCommandCodec.unpack(invalid), /Invalid shooter command/)
	}
})
