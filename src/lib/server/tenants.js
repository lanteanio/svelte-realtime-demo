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
 * Complete a transient publication by replaying its latest value into every
 * scope except the writer's own, whose transient frames already use replay.
 *
 * @param {{ tenantId?: string | null, publish: (topic: string, event: string, data: any, options?: any) => any, tenant: (id: string) => { publish: (topic: string, event: string, data: any, options?: any) => any } }} ctx
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {any} [options]
 */
export function publishToOtherScopes(ctx, topic, event, data, options) {
	if (ctx.tenantId != null) publish(topic, event, data, options)
	for (const tenantId of DEMO_TENANTS) {
		if (tenantId !== ctx.tenantId) ctx.tenant(tenantId).publish(topic, event, data, options)
	}
}
