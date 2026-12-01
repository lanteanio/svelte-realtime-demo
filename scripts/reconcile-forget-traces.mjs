import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createChatRooms } from '../src/lib/server/chat-rooms.js'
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
		// Restart the chat inventory now that all writers use the same image.
		// The room workers continue large inventories and drain historic excess in bounded batches.
		if (!await createChatRooms(redis).reconcile({ restart: true })) {
			console.log('Chat inventory continues on the workers. Monitor demo_chat_reconciliation_ready and demo_chat_last_reconciled_timestamp_seconds.')
		}
	}
} finally {
	await redis.quit()
}
