import { publish } from 'svelte-realtime/server'

/**
 * The demo's tenants: the two fictional companies /demos/tenants switches a
 * session between. A session's tenant is one of these or null.
 */
export const DEMO_TENANTS = Object.freeze(['acme', 'globex'])

/** @param {unknown} value */
export function isDemoTenant(value) {
	return typeof value === 'string' && DEMO_TENANTS.includes(value)
}

/**
 * Publish a shared gallery event once in the public scope and once in each
 * demo tenant's scope. Use this only for topics intentionally shared by the app.
 *
 * The server publish helper reaches the public scope from a scoped handler
 * through the same cluster and replay routing as ordinary publication.
 *
 * @param {{ tenantId?: string | null, publish: (topic: string, event: string, data: any, options?: any) => any, tenant: (id: string) => { publish: (topic: string, event: string, data: any, options?: any) => any } }} ctx
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {any} [options]
 */
export function publishToEveryScope(ctx, topic, event, data, options) {
	if (ctx.tenantId == null) ctx.publish(topic, event, data, options)
	else publish(topic, event, data, options)
	for (const tenantId of DEMO_TENANTS) {
		if (tenantId === ctx.tenantId) ctx.publish(topic, event, data, options)
		else ctx.tenant(tenantId).publish(topic, event, data, options)
	}
}

/**
 * Publish a shared non-replay event directly through `platform.publish` to
 * the public scope and each demo tenant scope, for timers without a handler ctx.
 *
 * @param {{ publish: (topic: string, event: string, data: any, options?: any) => any }} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {any} [options]
 */
export async function publishPlatformToEveryScope(platform, topic, event, data, options) {
	const topics = [topic, ...DEMO_TENANTS.map((tenantId) => `@t/${tenantId}/${topic}`)]
	let firstError = null
	for (const wireTopic of topics) {
		try {
			await platform.publish(wireTopic, event, data, options)
		} catch (error) {
			firstError ??= error
		}
	}
	if (firstError) throw firstError
}

/**
 * Publish movement at full rate without filling every scope's replay buffer.
 * The writer's own scope keeps ordinary replayed delivery. The other scopes
 * receive unsequenced live frames so their replay watermarks stay valid.
 *
 * @param {{ tenantId?: string | null, publish: (topic: string, event: string, data: any, options?: any) => any, platform: { publish: (topic: string, event: string, data: any, options?: any) => any } }} ctx
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {any} [options]
 */
export function publishTransientToEveryScope(ctx, topic, event, data, options) {
	ctx.publish(topic, event, data, options)
	const transientOptions = { ...options, seq: false }
	if (ctx.tenantId != null) ctx.platform.publish(topic, event, data, transientOptions)
	for (const tenantId of DEMO_TENANTS) {
		if (tenantId === ctx.tenantId) continue
		ctx.platform.publish(`@t/${tenantId}/${topic}`, event, data, transientOptions)
	}
}

/**
 * Publish a final position, attempting each scope at most once. A failed scope
 * does not stop the other scopes or turn an already-committed write into an
 * unhandled rejection. Returns the failed scope ids for an operator warning.
 *
 * @param {{ tenantId?: string | null, publish: (topic: string, event: string, data: any, options?: any) => any, tenant: (id: string) => { publish: (topic: string, event: string, data: any, options?: any) => any } }} ctx
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {boolean} [includeWriter]
 * @returns {{ scope: string | null, error: any }[]}
 */
export function publishFinalToEveryScope(ctx, topic, event, data, includeWriter = true) {
	const failures = []
	const writerScope = ctx.tenantId ?? null
	for (const scope of [null, ...DEMO_TENANTS]) {
		if (!includeWriter && scope === writerScope) continue
		try {
			if (scope == null) {
				if (writerScope == null) ctx.publish(topic, event, data, undefined)
				else publish(topic, event, data, undefined)
			} else if (scope === writerScope) ctx.publish(topic, event, data, undefined)
			else ctx.tenant(scope).publish(topic, event, data, undefined)
		} catch (error) {
			failures.push({ scope, error })
		}
	}
	return failures
}
