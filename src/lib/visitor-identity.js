import { getContext, setContext } from 'svelte'

const key = Symbol('visitor identity')

/**
 * @typedef {{id: string, name: string, color: string, org: string | null, tenant: string | null}} Visitor
 * @typedef {{current: Visitor, temporary: boolean, confirmed: boolean, sessionHelp: string}} VisitorContext
 */

/** @param {VisitorContext} visitor */
export function provideVisitorIdentity(visitor) {
	setContext(key, visitor)
}

/** @returns {VisitorContext} */
export function useVisitorIdentity() {
	return getContext(key)
}

/**
 * A temporary document means the server could not save or load a session.
 * A saved document followed by a temporary socket can also mean the browser
 * declined the cookie. The cookie is HTTP-only, so offer both remedies.
 * @param {boolean} temporaryDocument
 */
export function sessionHelp(temporaryDocument) {
	return temporaryDocument
		? 'The server could not open a saved session. Reload in a few minutes to try again.'
		: 'Allow cookies for this site and reload. If cookies are already allowed, try reloading in a few minutes.'
}
