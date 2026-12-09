import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { NOTIFICATION_QUEUE_LIMITS } from '../../src/lib/server/notification-queue.js'
import { publishToEveryScope } from '../../src/lib/server/tenants.js'

async function handlers() {
	const calls = { activity: [], published: [], tenantPublished: [], failures: [], refusals: [], lookups: [], pushes: [], queued: [] }
	let enqueueOutcome = 'OK'
	let dueEntries = []
	let cancelled = null
	let purged = []
	let failedActivityWrites = 0
	let claimError
	// The queue's own bounds are exercised against real Redis in
	// test/redis/notification-queue.test.js; here it only records calls.
	const queue = {
		enqueue: async entry => { calls.queued.push(entry); return enqueueOutcome },
		takeDue: async () => {
			if (claimError) throw claimError
			const entries = dueEntries
			dueEntries = []
			const receipts = entries.map(({ id }) => ({ id: 'fired:' + id, pushId: id, kind: 'fired' }))
			return { removed: entries.map(entry => entry.id), entries, receipts, evicted: entries.length ? [{ id: 'old' }] : [] }
		},
		cancel: async () => cancelled,
		purge: async () => purged,
		list: async () => []
	}
	let activityError = new Error('activity write failed')
	let activityGate
	let pushResult = { ack: 'ok' }
	let pushError
	class LiveError extends Error { constructor(code, message) { super(message); this.code = code } }
	const live = Object.assign(handler => handler, {
		stream: (_topic, handler) => handler,
		cron: (_schedule, _topic, handler) => handler,
		push: async (...args) => { calls.pushes.push(args); if (pushError) throw pushError; return pushResult }
	})
	const deps = {
		live, LiveError, ACTIVITY_KEY: 'activity', ACTIVITY_CAP: 50,
		TOPICS: { demoNotificationsScheduled: 'scheduled', demoNotificationsActivity: 'activity' },
		leader: { instanceId: 'worker-one' },
		registry: { instanceId: 'worker-one', lookup: async id => { calls.lookups.push(id); return { instanceId: 'worker-one' } } },
		metrics: { counter: name => ({ inc: value => (name.includes('refusals') ? calls.refusals : calls.failures).push(value) }) },
		createNotificationQueue: () => queue,
		publishToEveryScope,
		redis: { redis: {
			// Direct hash commands only exist so that a handler bypassing the
			// queue still runs, and fails on its outcome rather than here.
			hset: async (...args) => { calls.queued.push(args); return 1 },
			hvals: async () => [], hkeys: async () => [], hget: async () => null, hdel: async () => 0,
			multi: () => {
				// Any command can be queued; exec answers lrange with a list and
				// everything else with 1, in queue order.
				const queued = []
				const pipeline = new Proxy({}, {
					get: (_target, name) => name === 'exec'
						? async () => {
							if (activityGate) await activityGate
							if (failedActivityWrites > 0) { failedActivityWrites--; throw activityError }
							return queued.map((command) => [null, command === 'lrange' ? [] : 1])
						}
						: (...args) => {
							if (name === 'lpush') calls.activity.push(JSON.parse(args[1]))
							queued.push(name)
							return pipeline
						}
				})
				return pipeline
			}
		} }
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
		failClaim: error => { claimError = error },
		cancelReturns: entry => { cancelled = entry },
		purgeReturns: entries => { purged = entries },
		delayActivity: gate => { activityGate = gate },
		failActivityWrites: (n, error = activityError) => { failedActivityWrites = n; activityError = error },
		dismiss: () => { pushResult = { ack: 'dismiss' } },
		ctx: {
			user: { id: 'a1111111-1111-4111-8111-111111111111', name: 'Visitor', color: '#888888' },
			publish: (...args) => calls.published.push(args),
			tenant: (id) => ({ publish: (...args) => calls.tenantPublished.push([id, ...args]) })
		},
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
	assert.deepEqual(h.calls.tenantPublished.map(([scope, topic, event]) => [scope, topic, event]), [
		['acme', 'scheduled', 'created'], ['globex', 'scheduled', 'created'],
		['acme', 'activity', 'created'], ['globex', 'activity', 'created']
	])
})

test('the scheduler fires what the queue hands it as due', async () => {
	const h = await handlers()
	const entry = { id: 'c3333333-3333-4333-8333-333333333333', fromUserId: h.ctx.user.id, fromUserName: 'Visitor', fromUserColor: '#888888', toUserId: h.args.recipientId, toUserName: 'Recipient', text: 'Later', fireAt: Date.now() - 1 }
	h.due([entry])
	await h.module.tickScheduler(h.ctx)
	assert.deepEqual(
		h.calls.published.filter(([topic]) => topic === 'scheduled').map(([topic, event, data]) => [topic, event, data]),
		[['scheduled', 'deleted', { id: entry.id }]]
	)
	assert.deepEqual(
		h.calls.tenantPublished.filter(([, topic]) => topic === 'scheduled').map(([scope, topic, event, data]) => [scope, topic, event, data]),
		[
			['acme', 'scheduled', 'deleted', { id: entry.id }],
			['globex', 'scheduled', 'deleted', { id: entry.id }]
		]
	)
	assert.deepEqual(h.calls.published.filter(([topic]) => topic === 'activity').slice(0, 2).map(([topic, event, data]) => [topic, event, data]), [
		['activity', 'deleted', { id: 'old' }], ['activity', 'created', { id: 'fired:' + entry.id, pushId: entry.id, kind: 'fired' }]
	])
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(h.calls.pushes[0][0].userId, h.args.recipientId)
})

const scheduled = (id, overrides = {}) => ({
	id, fromUserId: 'a1111111-1111-4111-8111-111111111111', fromUserName: 'Visitor', fromUserColor: '#888888',
	toUserId: 'b2222222-2222-4222-8222-222222222222', toUserName: 'Recipient', text: 'Later', fireAt: Date.now() - 1, ...overrides
})

test('a recipient id must be a whole UUID, not one with text around it', async () => {
	for (const recipientId of ['b2222222-2222-4222-8222-222222222222x', 'xb2222222-2222-4222-8222-222222222222', '']) {
		const h = await handlers()
		await assert.rejects(h.module.sendNotification(h.ctx, { ...h.args, recipientId, scheduleSec: 30 }), { code: 'VALIDATION' })
		assert.equal(h.calls.queued.length, 0)
	}
})

test('scheduling needs a visitor id as the sender', async () => {
	const h = await handlers()
	const ctx = { ...h.ctx, user: { ...h.ctx.user, id: 'not-a-visitor-id' } }
	await assert.rejects(h.module.sendNotification(ctx, { ...h.args, scheduleSec: 30 }), { code: 'VALIDATION' })
	assert.equal(h.calls.queued.length, 0)
})

test('clipping text and names never leaves half of a surrogate pair', async () => {
	const h = await handlers()
	const emoji = '\u{1F600}'
	const ctx = { ...h.ctx, user: { ...h.ctx.user, name: 'c'.repeat(39) + emoji } }
	await h.module.sendNotification(ctx, { ...h.args, text: 'a'.repeat(199) + emoji, recipientName: 'b'.repeat(39) + emoji, scheduleSec: 30 })
	const [entry] = h.calls.queued
	assert.equal(entry.text.isWellFormed(), true)
	assert.equal(entry.toUserName.isWellFormed(), true)
	assert.equal(entry.fromUserName.isWellFormed(), true)
	assert.deepEqual([entry.text.length, entry.toUserName.length, entry.fromUserName.length], [199, 39, 39])
	// A lone surrogate sent by the client is replaced, not dropped.
	const lone = await handlers()
	await lone.module.sendNotification({ ...lone.ctx, user: { ...lone.ctx.user, name: 'n\udc00' } }, { ...lone.args, text: 'x\ud83dy', scheduleSec: 30 })
	assert.deepEqual([lone.calls.queued[0].text, lone.calls.queued[0].fromUserName], ['x\ufffdy', 'n\ufffd'])
	// Text that fits is kept whole, emoji included.
	const whole = await handlers()
	await whole.module.sendNotification(whole.ctx, { ...whole.args, text: 'hi ' + emoji, scheduleSec: 30 })
	assert.equal(whole.calls.queued[0].text, 'hi ' + emoji)
})

test('the largest entry validated input can build fits the queue entry limit', async () => {
	const h = await handlers()
	// JSON writes each control character as six bytes, the most any character costs.
	const control = '\u0001'
	const ctx = { ...h.ctx, user: { ...h.ctx.user, name: control.repeat(60), color: '#ffffff' } }
	await h.module.sendNotification(ctx, { ...h.args, text: control.repeat(300), recipientName: control.repeat(60), scheduleSec: 30 })
	const [entry] = h.calls.queued
	assert.deepEqual([entry.text.length, entry.toUserName.length, entry.fromUserName.length], [200, 40, 40])
	const bytes = Buffer.byteLength(JSON.stringify(entry))
	assert.ok(bytes <= NOTIFICATION_QUEUE_LIMITS.entryBytes, `${bytes} bytes`)
})

test('a failed outcome write for one claimed entry does not strand the other due pushes', async () => {
	const h = await handlers()
	const ids = ['c1111111-1111-4111-8111-111111111111', 'c2222222-2222-4222-8222-222222222222', 'c3333333-3333-4333-8333-333333333333']
	h.due(ids.map((id) => scheduled(id)))
	h.failActivityWrites(1)
	await h.module.tickScheduler(h.ctx)
	await new Promise(resolve => setImmediate(resolve))
	assert.deepEqual(h.calls.published.filter(([topic, event]) => topic === 'scheduled' && event === 'deleted').map(([, , data]) => data.id), ids)
	assert.equal(h.calls.pushes.length, 3)
})

test('cancel and purge announce what the queue removed', async () => {
	const c = await handlers()
	const entry = scheduled('c4444444-4444-4444-8444-444444444444')
	c.cancelReturns(entry)
	assert.deepEqual(await c.module.cancelScheduled(c.ctx, entry.id), { ok: true, id: entry.id })
	assert.deepEqual(
		c.calls.published.filter(([topic]) => topic === 'scheduled').map(([topic, event, data]) => [topic, event, data]),
		[['scheduled', 'deleted', { id: entry.id }]]
	)
	assert.deepEqual(
		c.calls.tenantPublished.filter(([, topic]) => topic === 'scheduled').map(([scope, topic, event, data]) => [scope, topic, event, data]),
		[
			['acme', 'scheduled', 'deleted', { id: entry.id }],
			['globex', 'scheduled', 'deleted', { id: entry.id }]
		]
	)
	assert.equal(c.calls.activity[0].kind, 'cancelled')

	const p = await handlers()
	p.purgeReturns([scheduled('c5555555-5555-4555-8555-555555555555'), scheduled('c6666666-6666-4666-8666-666666666666')])
	assert.equal((await p.module.purge(p.ctx)).scheduled, 2)
	assert.deepEqual(p.calls.published.filter(([topic]) => topic === 'scheduled').map(([, event, data]) => [event, data.id]),
		[['deleted', 'c5555555-5555-4555-8555-555555555555'], ['deleted', 'c6666666-6666-4666-8666-666666666666']])
	assert.deepEqual(p.calls.tenantPublished.filter(([, topic]) => topic === 'scheduled').map(([scope, , event, data]) => [scope, event, data.id]), [
		['acme', 'deleted', 'c5555555-5555-4555-8555-555555555555'],
		['globex', 'deleted', 'c5555555-5555-4555-8555-555555555555'],
		['acme', 'deleted', 'c6666666-6666-4666-8666-666666666666'],
		['globex', 'deleted', 'c6666666-6666-4666-8666-666666666666']
	])
})

test('a slow outcome write does not delay the other claimed pushes', async () => {
	const h = await handlers()
	const entries = Array.from({ length: 3 }, () => scheduled(crypto.randomUUID()))
	h.due(entries)
	let release = () => {}
	h.delayActivity(new Promise(resolve => { release = () => resolve(undefined) }))
	const ticking = h.module.tickScheduler(h.ctx)
	try {
		await new Promise(resolve => setImmediate(resolve))
		assert.equal(h.calls.pushes.length, entries.length)
		assert.equal(h.calls.published.filter(([topic, event, row]) => topic === 'activity' && event === 'created' && row.kind === 'fired').length, entries.length)
		assert.deepEqual(h.calls.published.filter(([topic]) => topic === 'scheduled').map(([, , data]) => data.id), entries.map(item => item.id))
	} finally {
		release()
		await ticking
	}
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(h.calls.activity.filter(row => row.kind === 'delivered').length, entries.length)
})

test('a failed claim dispatches nothing and diagnostics omit Redis arguments', async () => {
	const h = await handlers()
	const marker = 'private text from the Redis command'
	h.due([scheduled(crypto.randomUUID())])
	h.failClaim(Object.assign(new Error(marker), { command: { name: 'eval', args: [marker] } }))
	await assert.rejects(h.module.tickScheduler(h.ctx), { message: 'Could not claim due notifications' })
	assert.deepEqual(h.calls.pushes, [])
	assert.deepEqual(h.calls.published, [])
})
