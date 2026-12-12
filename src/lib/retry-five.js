// Same-key calls in one microtask share a single client request. Yield
// between sends so the server handles five attempts without waiting for
// a network round trip. Keep controls locked until every reply settles.
export async function retryFive(send, onSuccess = (_value, _index) => {}, onSettled = () => {}) {
	async function attempt(index) {
		try {
			onSuccess(await send(), index)
		} finally {
			onSettled()
		}
	}
	const calls = []
	for (let index = 0; index < 5; index++) {
		if (index) await Promise.resolve()
		calls.push(attempt(index))
	}
	return Promise.allSettled(calls)
}
