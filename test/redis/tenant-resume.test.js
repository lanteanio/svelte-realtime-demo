import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { live, realtime, setCronPlatform } from 'svelte-realtime/server'
import { createTestEnv } from 'svelte-realtime/testing'
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis'
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay'
import { publishToEveryScope, publishFinalToEveryScope, setTenantScopeTracker } from '../../src/lib/server/tenants.js'

if (!process.env.REDIS_TEST_URL) throw new Error('REDIS_TEST_URL must name an isolated test Redis')
const client = createRedisClient({ url: process.env.REDIS_TEST_URL })
after(async () => { await client.redis.quit() })

async function waitFor(check) {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (await check()) return
		await sleep(20)
	}
	assert.fail('condition did not become true')
}

/** Resume from the client's sequence and epoch. A bare sequence requests a fresh snapshot. */
function resume(visitor, path, args, { seq, epoch }) {
	const id = `resume-${crypto.randomUUID()}`
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => { stop(); reject(new Error(`${path} resume timed out`)) }, 5000)
		const stop = visitor.onMessage(({ topic, event, data }) => {
			if (topic !== '__rpc' || event !== id || data?.attach) return
			clearTimeout(timer)
			stop()
			resolve(data)
		})
		visitor.sendRaw(new TextEncoder().encode(JSON.stringify({ rpc: path, id, args, stream: true, seq, epoch })).buffer)
	})
}

test('a visitor resuming in a tenant nobody used meanwhile receives the sequenced events published in between', async (t) => {
	realtime({ tenant: user => user?.tenant ?? null })
	const env = createTestEnv()
	env.platform.replay = createReplay(client, { ttl: 60, maxTopics: 100 })
	setCronPlatform(env.platform)
	const activityTopic = board => `board:${board}:activity`
	const notesTopic = board => `board:${board}:notes`
	env.register('board', {
		activity: live.stream((ctx, board) => activityTopic(board), async () => [], { merge: 'latest', max: 30, replay: true }),
		notes: live.stream((ctx, board) => notesTopic(board), async () => [{ note_id: 'note', x: 0, y: 0 }], { merge: 'crud', key: 'note_id', replay: true }),
		log: live((ctx, board, entry) => publishToEveryScope(ctx, activityTopic(board), 'created', entry)),
		settle: live((ctx, board, note) => { publishFinalToEveryScope(ctx, notesTopic(board), 'updated', note, true) })
	})
	let acmeInUse = true
	const previousTracker = setTenantScopeTracker({ isActive: tenant => tenant !== 'acme' || acmeInUse })
	t.after(() => { setTenantScopeTracker(previousTracker); env.cleanup(); realtime({ tenant: null }) })

	const board = `resume-${crypto.randomUUID()}`
	const acmeActivity = `@t/acme/${activityTopic(board)}`
	const acmeNotes = `@t/acme/${notesTopic(board)}`
	const visitor = env.connect({ id: 'acme-visitor', tenant: 'acme' })
	const activity = visitor.subscribe('board/activity', board)
	const notes = visitor.subscribe('board/notes', board)
	await activity.waitFor(value => Array.isArray(value))
	await notes.waitFor(value => Array.isArray(value))
	const writer = env.connect({ id: 'public-writer', tenant: null })

	await writer.call('board/log', board, { id: 'before', action: 'added a note' })
	await writer.call('board/settle', board, { note_id: 'note', x: 10, y: 20 })
	await activity.waitFor(value => value.some(entry => entry.id === 'before'))
	await notes.waitFor(value => value.some(note => note.x === 10))
	await waitFor(async () => await env.platform.replay.seq(acmeActivity) === 1 && await env.platform.replay.seq(acmeNotes) === 1)
	const seenActivity = await env.platform.replay.read(acmeActivity, 1)
	const seenNotes = await env.platform.replay.read(acmeNotes, 1)

	// The only acme socket goes away and its reconnect grace runs out.
	visitor.disconnect()
	acmeInUse = false
	await writer.call('board/log', board, { id: 'while-away', action: 'tidied the board' })
	await writer.call('board/settle', board, { note_id: 'note', x: 300, y: 400 })
	await waitFor(async () => await env.platform.replay.seq(activityTopic(board)) === 2 && await env.platform.replay.seq(notesTopic(board)) === 2)

	visitor.reconnect()
	acmeInUse = true
	const resumedActivity = await resume(visitor, 'board/activity', [board], seenActivity)
	const resumedNotes = await resume(visitor, 'board/notes', [board], seenNotes)
	assert.equal(resumedActivity.ok, true)
	assert.equal(resumedNotes.ok, true)
	assert.equal(resumedActivity.replay, true)
	assert.equal(resumedNotes.replay, true)
	assert.deepEqual(resumedActivity.data.map(envelope => envelope.data?.id), ['while-away'],
		'the activity resume carries the entry published while acme was idle')
	assert.deepEqual(resumedNotes.data.map(envelope => [envelope.event, envelope.data?.x, envelope.data?.y]), [['updated', 300, 400]],
		'the notes resume carries the position settled while acme was idle')
	writer.disconnect()
	visitor.disconnect()
})
