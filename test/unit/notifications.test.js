import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'

async function handlers() {
	const calls = { activity: [], published: [], failures: [], refusals: [], lookups: [], pushes: [], queued: [] }
	let enqueueOutcome = 'OK'
	let dueEntries = []
	// The queue's own bounds are exercised against real Redis in
	// test/redis/notification-queue.test.js; here it only records calls.
	const queue = {
		enqueue: async entry => { calls.queued.push(entry); return enqueueOutcome },
		takeDue: async () => { const due = dueEntries; dueEntries = []; return due },
		cancel: async () => null,
		purge: async () => [],
		list: async () => []
	}
	let pushResult = { ack: 'ok' }
	let pushError
	class LiveError extends Error { constructor(code, message) { super(message); this.code = code } }
	const live = Object.assign(handler => handler, {
		stream: (_topic, handler) => handler,
		cron: (_schedule, _topic, handler) => handler,
		push: async (...args) => { calls.pushes.push(args); if (pushError) throw pushError; return pushResult }
	})
	const deps = {
		live, LiveError,
		TOPICS: { demoNotificationsScheduled: 'scheduled', demoNotificationsActivity: 'activity' },
		leader: { instanceId: 'worker-one' },
		registry: { instanceId: 'worker-one', lookup: async id => { calls.lookups.push(id); return { instanceId: 'worker-one' } } },
		metrics: { counter: name => ({ inc: value => (name.includes('refusals') ? calls.refusals : calls.failures).push(value) }) },
		createNotificationQueue: () => queue,
		redis: { redis: {
			// Direct hash commands only exist so that a handler bypassing the
			// queue still runs, and fails on its outcome rather than here.
			hset: async (...args) => { calls.queued.push(args); return 1 },
			hvals: async () => [], hkeys: async () => [], hget: async () => null, hdel: async () => 0,
			multi: () => {
			const pipeline = {
				lpush: (_key, raw) => { calls.activity.push(JSON.parse(raw)); return pipeline },
				lrange: () => pipeline, ltrim: () => pipeline,
				exec: async () => [[null, 1], [null, []], [null, 'OK']]
			}
			return pipeline
		} } }
	}
	let source = readFileSync(new URL('../../src/live/demos/notifications.js', import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter(node => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = `notificationTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	let module
	try {
		module = await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${source}`).toString('base64'))
	} finally { delete globalThis[key] }
	return {
		module, calls, LiveError,
		failPush: error => { pushError = error },
		refuseEnqueue: outcome => { enqueueOutcome = outcome },
		due: entries => { dueEntries = entries },
		dismiss: () => { pushResult = { ack: 'dismiss' } },
		ctx: { user: { id: 'a1111111-1111-4111-8111-111111111111', name: 'Visitor', color: '#888888' }, publish: (...args) => calls.published.push(args) },
		args: { recipientId: 'b2222222-2222-4222-8222-222222222222', recipientName: 'Recipient', text: 'Hello', scheduleSec: 0 }
	}
}

test('notification delivery retains useful success and dismissal outcomes', async () => {
	const h = await handlers()
	assert.deepEqual(await h.module.sendNotification(h.ctx, h.args), { ok: true, ack: 'ok', via: 'local', toInstance: 'worker-o' })
	h.dismiss()
	assert.equal((await h.module.sendNotification(h.ctx, h.args)).ack, 'dismiss')
	assert.deepEqual(h.calls.activity.map(entry => entry.kind), ['delivered', 'dismissed'])
	assert.deepEqual(h.calls.failures, [])
})

test('notification failures never return or publish backend text', async () => {
	for (const makeError of [h => new Error('redis://private-host/secret-token'), h => new h.LiveError('INTERNAL', 'private transport detail')]) {
		const h = await handlers()
		h.failPush(makeError(h))
		const result = await h.module.sendNotification(h.ctx, h.args)
		assert.deepEqual(result, { ok: false, kind: 'error', code: 'DELIVERY_FAILED', error: 'Notification could not be delivered', via: 'local', toInstance: 'worker-o' })
		assert.equal(h.calls.activity[0].error, result.error)
		assert.equal(h.calls.activity[0].code, result.code)
		assert.doesNotMatch(JSON.stringify([result, h.calls]), /private|redis:|secret-token/)
		assert.deepEqual(h.calls.failures, [{ outcome: 'error' }])
	}
})

test('known notification failures use stable allowlisted outcomes', async () => {
	for (const [code, kind, message] of [['NOT_FOUND', 'offline', 'Recipient is offline'], ['TIMEOUT', 'timeout', 'Notification timed out']]) {
		const h = await handlers()
		h.failPush(new h.LiveError(code, 'private diagnostic'))
		const result = await h.module.sendNotification(h.ctx, h.args)
		assert.equal(result.kind, kind)
		assert.equal(result.error, message)
		assert.equal(h.calls.activity[0].error, message)
		assert.deepEqual(h.calls.failures, [{ outcome: kind }])
	}
})

test('a recipient that is not a visitor id is refused before it is queued or pushed', async () => {
	for (const scheduleSec of [0, 30]) {
		const h = await handlers()
		const args = { ...h.args, recipientId: 'x'.repeat(900 * 1024), scheduleSec }
		await assert.rejects(h.module.sendNotification(h.ctx, args), { code: 'VALIDATION' })
		// Counts only: a recorded call would carry the 900 KiB id into the diff.
		assert.deepEqual([h.calls.queued.length, h.calls.pushes.length, h.calls.published.length], [0, 0, 0])
	}
})

test('scheduling goes through the bounded queue and a refusal publishes nothing', async () => {
	for (const outcome of ['SENDER_FULL', 'QUEUE_FULL']) {
		const h = await handlers()
		h.refuseEnqueue(outcome)
		await assert.rejects(h.module.sendNotification(h.ctx, { ...h.args, scheduleSec: 30 }), { code: 'FULL' })
		assert.equal(h.calls.queued.length, 1)
		assert.deepEqual(h.calls.published, [])
		assert.deepEqual(h.calls.refusals, [{ reason: outcome.toLowerCase() }])
	}
	const h = await handlers()
	const result = await h.module.sendNotification(h.ctx, { ...h.args, scheduleSec: 30 })
	assert.equal(result.scheduled, true)
	assert.equal(h.calls.queued[0].fromUserId, h.ctx.user.id)
	assert.equal(h.calls.queued[0].toUserId, h.args.recipientId)
	assert.deepEqual(h.calls.published.map(([topic, event]) => [topic, event]), [['scheduled', 'created'], ['activity', 'created']])
})

test('the scheduler fires what the queue hands it as due', async () => {
	const h = await handlers()
	const entry = { id: 'c3333333-3333-4333-8333-333333333333', fromUserId: h.ctx.user.id, fromUserName: 'Visitor', fromUserColor: '#888888', toUserId: h.args.recipientId, toUserName: 'Recipient', text: 'Later', fireAt: Date.now() - 1 }
	h.due([entry])
	await h.module.tickScheduler(h.ctx)
	assert.deepEqual(h.calls.published.filter(([topic]) => topic === 'scheduled'), [['scheduled', 'deleted', { id: entry.id }]])
	assert.equal(h.calls.activity[0].kind, 'fired')
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(h.calls.pushes[0][0].userId, h.args.recipientId)
})
