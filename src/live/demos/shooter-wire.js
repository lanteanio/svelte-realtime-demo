import { MAX_STEP } from './shooter.shared.js'

/** The shared command codec receives movement batches and shot payloads. */
export function decodeClientCommand(command) {
	if (command !== null && typeof command === 'object' && !Array.isArray(command)) {
		// JSON and binary decoding both produce ordinary records. If a
		// prototype contributes enumerable keys, only count own fields.
		const prototype = Object.getPrototypeOf(command)
		let inherited = false
		for (const _key in prototype) { inherited = true; break }
		let count = 0
		if (command.type === 'move') {
			for (const key in command) {
				if (inherited && !Object.hasOwn(command, key)) continue
				if (key !== 'type' && key !== 'dx' && key !== 'dy') throw new TypeError('Invalid shooter command')
				count++
			}
			if (count === 3 && Number.isFinite(command.dx) && Math.abs(command.dx) <= MAX_STEP
				&& Number.isFinite(command.dy) && Math.abs(command.dy) <= MAX_STEP) {
				return { type: 'move', dx: command.dx, dy: command.dy }
			}
		} else {
			for (const key in command) {
				if (inherited && !Object.hasOwn(command, key)) continue
				if (key !== 'angle') throw new TypeError('Invalid shooter command')
				count++
			}
			if (count === 1 && Number.isFinite(command.angle) && Math.abs(command.angle) <= Math.PI) return { angle: command.angle }
		}
	}
	throw new TypeError('Invalid shooter command')
}

export const clientCommandCodec = { pack: decodeClientCommand, unpack: decodeClientCommand }

// Keep hp on every entity so moving players use the field-delta encoder.
export const shooterState = {
	pack({ x, y, hp, score, npc = false }) {
		const packed = { x, y, hp }
		if (score) packed.score = score
		if (npc) packed.npc = true
		return packed
	},
	unpack({ x, y, hp = 3, score = 0, npc = false }) {
		return npc ? { x, y, hp, score, npc: true } : { x, y, hp, score }
	}
}
