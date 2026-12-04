import { LiveError } from 'svelte-realtime/server'
import { redis } from '$lib/server/redis'
import { identitySessionKey, sessionRevocation } from '$lib/server/identity-session'
import { anonymousSourceUuid, sourceDigestOf } from '$lib/server/rpc-budget-key'
import { sessionOf } from '$lib/server/session-revocation'

/** Called immediately before a storage write, including each slug retry. */
export function boardOwnerBinding(ctx) {
	const visitor = ctx.ws.getUserData()
	const sid = sessionOf(visitor)
	const source = sourceDigestOf(visitor)
	function checkLocal() {
		if (!ctx.user?.id || visitor.id !== ctx.user.id || (!sid && (visitor.anonymous !== true || !source)) || sessionRevocation.refuses(ctx.ws)) {
			throw new LiveError('UNAUTHENTICATED', 'Your session has ended.')
		}
	}
	checkLocal()
	if (!source) throw new LiveError('UNAVAILABLE', 'Board storage allowance is unavailable. Try again.')
	return {
		ownerId: sid ? ctx.user.id : anonymousSourceUuid(source, 'board-capacity'),
		sourceId: anonymousSourceUuid(source, 'board-capacity-source'),
		async verifyActive() {
			checkLocal()
			if (!sid) return
			if (redis.redis.status !== 'ready') throw new LiveError('UNAVAILABLE', 'Session storage is unavailable. Try again.')
			// Bound the per-owner database transaction while the session store
			// confirms a write. No shared quota lock is held during this read.
			let timer
			try {
				const result = await Promise.race([
					redis.redis.hget(identitySessionKey(sid), 'id'),
					new Promise((_, reject) => {
						timer = setTimeout(() => reject(new Error('session lookup timed out')), 1200)
					})
				])
				if (result !== ctx.user.id) throw new LiveError('UNAUTHENTICATED', 'Your session has ended.')
				checkLocal()
			} catch (error) {
				if (error instanceof LiveError) throw error
				throw new LiveError('UNAVAILABLE', 'Session storage is unavailable. Try again.')
			} finally { clearTimeout(timer) }
		}
	}
}
