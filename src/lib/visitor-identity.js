import { getContext, setContext } from 'svelte'

const key = Symbol('visitor identity')

/**
 * @typedef {{id: string, name: string, color: string, org: string | null, tenant: string | null}} Visitor
 * @typedef {{current: Visitor, temporary: boolean, confirmed: boolean}} VisitorContext
 */

/** @param {VisitorContext} visitor */
export function provideVisitorIdentity(visitor) {
	setContext(key, visitor)
}

/** @returns {VisitorContext} */
export function useVisitorIdentity() {
	return getContext(key)
}
