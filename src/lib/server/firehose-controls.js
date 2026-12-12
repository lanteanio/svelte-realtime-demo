import { writeControl } from './versioned-control.js'
import { TOPICS } from './topics.js'
import { publishToEveryScope } from './tenants.js'

export const DEFAULT_SPEED = 5
export const DEFAULT_BIAS = 'uniform'
export const NEWS_SPEED_KEY = 'demos:news:speed'
export const TOPK_SPEED_KEY = 'demos:topk:speed'
export const TOPK_BIAS_KEY = 'demos:topk:bias'

// Publish after the atomic write so a reacting snapshot read observes
// this revision or a later one, including during a scheduled reset.
async function updateSpeed(client, ctx, key, topic, speed, changedBy) {
	const revision = await writeControl(client, key, speed, changedBy)
	publishToEveryScope(ctx, topic, 'set', { speed, revision, changedBy })
	return { ok: true, speed, revision }
}

export function updateNewsSpeed(client, ctx, speed, changedBy) {
	return updateSpeed(client, ctx, NEWS_SPEED_KEY, TOPICS.demoNewsControl, speed, changedBy)
}

export function updateTopkSpeed(client, ctx, speed, changedBy) {
	return updateSpeed(client, ctx, TOPK_SPEED_KEY, TOPICS.demoTopkSpeed, speed, changedBy)
}

export async function updateTopkBias(client, ctx, bias, changedBy) {
	const revision = await writeControl(client, TOPK_BIAS_KEY, bias, changedBy)
	publishToEveryScope(ctx, TOPICS.demoTopkBias, 'set', { bias, revision, changedBy })
	return { ok: true, bias, revision }
}

export function resetNewsControls(client, ctx) {
	return updateNewsSpeed(client, ctx, DEFAULT_SPEED, '')
}

export function resetTopkControls(client, ctx) {
	return Promise.all([updateTopkSpeed(client, ctx, DEFAULT_SPEED, ''), updateTopkBias(client, ctx, DEFAULT_BIAS, '')])
}
