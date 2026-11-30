/**
 * Share an in-flight Redis sample across Prometheus scrapes. A timed-out
 * read keeps its slot until Redis settles, so a stall cannot queue retries.
 * @param {() => Promise<string>} read
 */
export function createCachedScrape(read) {
	let reading = false
	let nextReadAt = 0
	let sample = Promise.resolve('')
	return function collect() {
		if (reading || Date.now() < nextReadAt) return sample
		reading = true
		sample = new Promise((resolve) => {
			const deadline = setTimeout(() => resolve(''), 250)
			Promise.resolve().then(read).then(resolve, () => resolve('')).finally(() => {
				clearTimeout(deadline)
				nextReadAt = Date.now() + 1000
				reading = false
			})
		})
		return sample
	}
}
