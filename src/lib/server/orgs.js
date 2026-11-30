/**
 * The demo's two fictional organizations. A session's `org` is one of these
 * or null; /demos/denials gates each org's audit log on it.
 */
export const DEMO_ORGS = Object.freeze(['acme', 'globex'])

/** @param {unknown} value @returns {value is 'acme' | 'globex'} */
export function isDemoOrg(value) {
	return typeof value === 'string' && DEMO_ORGS.includes(value)
}
