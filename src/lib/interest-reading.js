// Interest frames and population changes travel on separate streams. When
// they cross, the entities already visible establish a lower bound.

/**
 * @param {number} receiving remote entities in the live interest set
 * @param {number} population last reported world population, including self
 * @returns {{ receiving: number, total: number, culled: number }}
 */
export function interestReading(receiving, population) {
	const seen = Number.isFinite(receiving) && receiving > 0 ? Math.floor(receiving) : 0
	const reported = Number.isFinite(population) ? Math.floor(population) : 0
	// The floor is evidence rather than a clamp: an interest set holding N
	// remote entities proves the world carries at least N besides this client,
	// so a smaller reported figure is known to be out of date and the live count
	// is the better lower bound. Clamping the percentage instead would leave
	// the impossible pair on screen with a plausible number beside it, which is
	// the worse failure - the reader trusts the part they can check.
	const total = Math.max(0, reported - 1, seen)
	return { receiving: seen, total, culled: total > 0 ? Math.round(100 * (1 - seen / total)) : 0 }
}
