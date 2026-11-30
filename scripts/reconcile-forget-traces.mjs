import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createTraceLog } from '../src/lib/server/forget-traces.js'

const stage = process.argv[2]
if (!process.env.REDIS_URL || !['--begin-rollout', '--after-drain'].includes(stage)) {
	throw new Error('Provide REDIS_URL and either --begin-rollout or --after-drain.')
}
const { redis } = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false })
try {
	const traces = createTraceLog(redis)
	if (stage === '--begin-rollout') {
		await traces.beginRollout()
	} else {
		await traces.reconcileAfterDrain()
		if (!(await traces.stats())?.complete) throw new Error('Trace cutover did not complete.')
	}
} finally {
	await redis.quit()
}
