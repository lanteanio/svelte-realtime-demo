import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseAst } from 'vite'
import { publishToEveryScope } from '../../src/lib/server/tenants.js'

test('board cleanup compacts and expires on the lock session and removes committed rows for every audience', async () => {
	const source = readFileSync(new URL('../../src/live/boards.js', import.meta.url), 'utf8')
	const nodes = /** @type {any} */ (parseAst(source)).body
	const declaration = nodes.find(node => node.declaration?.declarations?.[0]?.id?.name === 'cleanupStaleBoards')
	const handler = declaration.declaration.declarations[0].init.arguments[2]
	const session = { marker: 'held' }
	const compact = async (slug, now, queryable) => {
		assert.equal(slug, 'stress-me-out')
		assert.equal(now, undefined, 'the store selects its shared clock')
		assert.equal(queryable, session)
		return [{ event: 'deleted', board_id: 'protected', note_id: 'retired' }]
	}
	let failOversized = false
	const oversized = async (ttl, protectedSlugs, queryable) => {
		if (failOversized) throw new Error('stale cleanup unavailable')
		assert.equal(ttl, 3600_000)
		assert.deepEqual(protectedSlugs, ['stress-me-out'])
		assert.equal(queryable, session)
		return [
			{ event: 'deleted', board_id: 'legacy', note_id: 'old' },
			{ event: 'created', board_id: 'legacy', note_id: 'next', note: { board_id: 'legacy', note_id: 'next', content: 'Now visible' } }
		]
	}
	const stale = async (_ttl, protectedSlugs, queryable) => {
		assert.deepEqual(protectedSlugs, ['stress-me-out'])
		assert.equal(queryable, session)
		return [{ board_id: 'expired', slug: 'old-board' }]
	}
	const run = new Function('withAdvisoryLock', 'compactProtectedNotes', 'compactOversizedStaleBoard', 'deleteStaleBoards', 'boardExistence', 'publishToEveryScope', 'TOPICS', 'PROTECTED_SLUGS', 'CLEANUP_LOCK_ID', 'BOARD_TTL_MS',
		'return ' + source.slice(handler.start, handler.end))(
		async (_id, work) => work(session), compact, oversized, stale, { invalidate() {} }, publishToEveryScope, { notes: id => 'notes:' + id, boards: 'boards' }, ['stress-me-out'], 900001, 3600_000)
	const sent = []
	const publish = scope => (topic, event, data) => sent.push([scope, topic, event, data])
	const ctx = { publish: publish(null), tenant: scope => ({ publish: publish(scope) }) }
	await run(ctx)
	for (const audience of [null, 'acme', 'globex']) {
		assert.deepEqual(sent.filter(row => row[0] === audience), [
			[audience, 'notes:protected', 'deleted', { note_id: 'retired' }],
			[audience, 'notes:legacy', 'deleted', { note_id: 'old' }],
			[audience, 'notes:legacy', 'created', { board_id: 'legacy', note_id: 'next', content: 'Now visible' }],
			[audience, 'boards', 'deleted', { board_id: 'expired' }]
		])
	}
	sent.length = 0
	failOversized = true
	await assert.rejects(run(ctx), /stale cleanup unavailable/)
	assert.deepEqual(sent.map(row => row.slice(0, 3)), [null, 'acme', 'globex'].map(scope => [scope, 'notes:protected', 'deleted']))
})

test('both synchronous and asynchronous storage report the same low-cardinality FULL refusal', async () => {
	const source = readFileSync(new URL('../../src/lib/server/board-capacity-metrics.js', import.meta.url), 'utf8')
	const nodes = /** @type {any} */ (parseAst(source)).body
	const fn = nodes.find(node => node.declaration?.id?.name === 'boardWrite').declaration
	const counts = []
	class LiveError extends Error { constructor(code, message) { super(message); this.code = code } }
	const invoke = new Function('LiveError', 'messages', 'full', 'return ' + source.slice(fn.start, fn.end))(
		LiveError, new Map([['visitor', 'Visitor capacity reached']]), { inc: labels => counts.push(labels) })
	const write = operation => invoke(operation, (code, message) => { throw new LiveError(code, message) })
	const full = Object.assign(new Error('storage limit'), { code: 'P0B01', detail: 'visitor' })
	assert.equal(await write(() => 12), 12)
	for (const op of [() => { throw full }, () => Promise.reject(full)]) {
		await assert.rejects(write(op), { code: 'FULL', message: 'Visitor capacity reached' })
	}
	const other = new Error('ordinary storage failure')
	await assert.rejects(write(() => { throw other }), error => error === other)
	assert.deepEqual(counts, [{ scope: 'visitor' }, { scope: 'visitor' }])
})
