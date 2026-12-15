/**
 * A short-lived board read. Concurrent callers share the pending query, but
 * only the query still registered for that board may fill the cache.
 */
export function createBoardCache({ ttlMs, maxEntries, now }, lookup = undefined) {
	const values = new Map()
	const pending = new Map()

	function store(id, value) {
		if (ttlMs <= 0 || maxEntries <= 0) return
		if (!values.delete(id) && values.size >= maxEntries) {
			values.delete(values.keys().next().value)
		}
		values.set(id, { value, expiresAt: now() + ttlMs })
	}

	async function fill(id, read, request) {
		try {
			const value = read ? await read() : await lookup(id)
			if (pending.get(id) === request) store(id, value)
			return value
		} finally {
			if (pending.get(id) === request) pending.delete(id)
		}
	}

	function load(id, read = undefined, options = undefined) {
		const cached = values.get(id)
		if (cached) {
			if (!options?.bypassTtl && cached.expiresAt > now()) return cached.value
			values.delete(id)
		}
		return start(id, read)
	}

	function start(id, read) {
		const active = pending.get(id)
		// During synchronous re-entry, fill has not returned its promise yet.
		if (active) return active.promise ?? Promise.resolve().then(() => active.promise)

		// A loader can invalidate its own result before its first await.
		const request = { promise: null }
		pending.set(id, request)
		request.promise = fill(id, read, request)
		return request.promise
	}

	return {
		load,
		prime(id, value) {
			pending.delete(id)
			store(id, value)
		},
		invalidate(id) {
			values.delete(id)
			pending.delete(id)
		},
		clear() {
			values.clear()
			pending.clear()
		},
		get empty() {
			return !values.size && !pending.size
		}
	}
}
