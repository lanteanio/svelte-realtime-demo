// Stand in for reads from the shared client without booting the app.
let failure
export function failReads(error) {
	failure = error
}

async function read(kind) {
	if (failure) throw failure
	return kind === 'online' ? 1 : []
}

export const galleryPresence = { initial: read, pushRecipients: read, options: () => ({}) }
export const breaker = undefined
export const redis = { redis: { hvals: read, lrange: read, get: async key => { await read(key); return null } } }
