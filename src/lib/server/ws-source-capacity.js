/** Keep live permits local to each worker. The upgrade hook only reads the
 * count because the adapter can abort a handshake without ever calling open. */
export function createSourceCapacity(limit) {
	/** @type {Map<string, number>} */
	const counts = new Map()
	/** @type {WeakMap<object, string>} */
	const sockets = new WeakMap()
	return {
		available(source) {
			return (counts.get(source) ?? 0) < limit
		},
		open(socket, source) {
			if (sockets.has(socket)) return true
			const held = counts.get(source) ?? 0
			if (held >= limit) return false
			counts.set(source, held + 1)
			sockets.set(socket, source)
			return true
		},
		close(socket) {
			const source = sockets.get(socket)
			if (source === undefined) return false
			sockets.delete(socket)
			const held = counts.get(source)
			if (held === 1) counts.delete(source)
			else counts.set(source, held - 1)
			return true
		}
	}
}
