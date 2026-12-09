/**
 * Schedule movement frames only while a direction is held.
 * @param {(x: number, y: number) => void} step
 * @param {() => void} idle
 */
export function movementInput(step, idle = () => {}) {
	const held = new Set()
	/** @type {number | null} */
	let frame = null
	let last = -Infinity

	/** @param {number} time */
	function tick(time) {
		frame = null
		if (!held.size) return
		if (time - last >= 33) {
			last = time
			step(Number(held.has('right')) - Number(held.has('left')),
				Number(held.has('down')) - Number(held.has('up')))
		}
		if (held.size) frame = requestAnimationFrame(tick)
	}

	function clear() {
		held.clear()
		if (frame !== null) cancelAnimationFrame(frame)
		frame = null
		idle()
	}

	return {
		/** @param {string} direction */
		press(direction) {
			held.add(direction)
			if (frame === null) frame = requestAnimationFrame(tick)
		},
		/** @param {string} direction */
		release(direction) {
			if (held.delete(direction) && !held.size) clear()
		},
		clear
	}
}
