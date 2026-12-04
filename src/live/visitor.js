// realtime-allow-public -- reports only the calling connection's display profile.
import { live } from 'svelte-realtime/server'
import { sessionOf } from '$lib/server/session-revocation'

export const myIdentity = live(ctx => {
	const visitor = ctx.ws.getUserData()
	return {
		id: visitor.id,
		name: visitor.name,
		color: visitor.color,
		org: visitor.org,
		tenant: ctx.tenantId ?? null,
		temporary: !sessionOf(visitor)
	}
})
