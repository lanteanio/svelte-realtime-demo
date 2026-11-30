import assert from 'node:assert/strict'
import test from 'node:test'
import {
	TASK_SCHEMA_RECHECK_MS, TaskSchemaError, createTaskSchemaWatch, describeTaskSchemaError, validateTaskSchema
} from '../../src/lib/server/task-schema.js'

const tasksDiffer = () => new TaskSchemaError([{ table: 'demos_jobs_tasks', difference: 'postgres schema: unexpected or incompatible check chk_demos_jobs_tasks_next' }])
const unreachable = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })

function harness() {
	let outcome = () => {}
	const timers = new Set()
	const delays = []
	const counts = { starts: 0, stops: 0 }
	const lines = []
	const watch = createTaskSchemaWatch({
		check: async () => outcome(),
		start: () => { counts.starts++ },
		stop: () => { counts.stops++ },
		random: () => 0.25,
		log: (line) => lines.push(line),
		setTimer: (callback, delay) => { const timer = { callback, delay }; timers.add(timer); delays.push(delay); return timer },
		clearTimer: (timer) => timers.delete(timer)
	})
	return {
		watch, counts, lines, timers, delays,
		answer: (next) => { outcome = next },
		running: () => counts.starts - counts.stops
	}
}

test('a schema difference at activation resolves, starts nothing and names the table', async () => {
	const h = harness()
	h.answer(() => { throw tasksDiffer() })
	await h.watch.activate()
	assert.deepEqual(h.counts, { starts: 0, stops: 0 })
	assert.deepEqual(h.watch.status(), { status: 'schema-mismatch', table: 'demos_jobs_tasks' })
	assert.equal(h.lines.length, 1)
	assert.match(h.lines[0], /demos_jobs_tasks: postgres schema: unexpected or incompatible check chk_demos_jobs_tasks_next/)
	assert.match(h.lines[0], /migrations\//)
})

test('a matching schema starts the runner once', async () => {
	const h = harness()
	await h.watch.activate()
	await h.watch.recheck()
	assert.deepEqual(h.counts, { starts: 1, stops: 0 })
	assert.deepEqual(h.watch.status(), { status: 'ok', table: null })
})

test('a check that could not run neither starts nor stops the runner', async () => {
	const stopped = harness()
	stopped.answer(() => { throw unreachable() })
	await stopped.watch.activate()
	assert.deepEqual(stopped.counts, { starts: 0, stops: 0 })
	assert.deepEqual(stopped.watch.status(), { status: 'checking', table: null })

	const running = harness()
	await running.watch.activate()
	running.answer(() => { throw unreachable() })
	await running.watch.recheck()
	await running.watch.recheck()
	assert.deepEqual(running.counts, { starts: 1, stops: 0 })
	assert.deepEqual(running.watch.status(), { status: 'ok', table: null })
	// One line per streak, and it names the error code, not a connection string.
	assert.equal(running.lines.length, 1)
	assert.match(running.lines[0], /ECONNREFUSED/)

	const mismatched = harness()
	mismatched.answer(() => { throw tasksDiffer() })
	await mismatched.watch.activate()
	mismatched.answer(() => { throw unreachable() })
	await mismatched.watch.recheck()
	assert.deepEqual(mismatched.counts, { starts: 0, stops: 0 })
	assert.deepEqual(mismatched.watch.status(), { status: 'schema-mismatch', table: 'demos_jobs_tasks' })
})

test('flipping between a difference and a match keeps at most one runner', async () => {
	const h = harness()
	const states = []
	for (const differs of [true, false, true, false, true]) {
		h.answer(differs ? () => { throw tasksDiffer() } : () => {})
		if (states.length === 0) await h.watch.activate()
		else await h.watch.recheck()
		// The same answer twice changes nothing.
		await h.watch.recheck()
		states.push([h.watch.status().status, h.running()])
	}
	assert.deepEqual(states, [['schema-mismatch', 0], ['ok', 1], ['schema-mismatch', 0], ['ok', 1], ['schema-mismatch', 0]])
	assert.deepEqual(h.counts, { starts: 2, stops: 2 })
	// One line per difference and one per recovery, not one per check.
	assert.equal(h.lines.filter((line) => line.includes('chk_demos_jobs_tasks_next')).length, 3)
	assert.equal(h.timers.size, 1, 'one pending re-check')
})

test('concurrent re-checks share one comparison', async () => {
	let calls = 0
	let release = () => {}
	const watch = createTaskSchemaWatch({
		check: () => { calls++; return new Promise((resolve) => { release = resolve }) },
		start: () => {}, stop: () => {}, log: () => {},
		setTimer: () => ({}), clearTimer: () => {}
	})
	const first = watch.recheck()
	const second = watch.recheck()
	release()
	await Promise.all([first, second])
	assert.equal(calls, 1)
})

test('re-checks start at a random offset inside one interval, then repeat every interval', async () => {
	const h = harness()
	await h.watch.activate()
	assert.deepEqual(h.delays, [TASK_SCHEMA_RECHECK_MS * 0.25])
	const [first] = h.timers
	h.timers.delete(first)
	await first.callback()
	assert.deepEqual(h.delays, [TASK_SCHEMA_RECHECK_MS * 0.25, TASK_SCHEMA_RECHECK_MS])
	assert.equal(h.counts.starts, 1)
})

test('destroy stops the runner and leaves no timer', async () => {
	const h = harness()
	await h.watch.activate()
	await h.watch.destroy()
	assert.deepEqual(h.counts, { starts: 1, stops: 1 })
	assert.equal(h.timers.size, 0)
	await h.watch.recheck()
	assert.equal(h.running(), 0, 'nothing starts after destroy')
})

test('a comparison that could not run surfaces its own error, not a schema difference', async () => {
	const client = { query: async () => { throw unreachable() } }
	await assert.rejects(validateTaskSchema(/** @type {any} */ (client)), (error) => {
		assert.equal(error instanceof TaskSchemaError, false)
		assert.equal(/** @type {any} */ (error).code, 'ECONNREFUSED')
		return true
	})
})

test('the operator line names every differing table, the difference and the migrations directory', () => {
	const line = describeTaskSchemaError(new TaskSchemaError([
		{ table: 'demos_jobs_tasks', difference: 'postgres schema: demos_jobs_tasks is missing expected column traceparent' },
		{ table: 'demos_jobs_idempotency', difference: 'postgres schema: demos_jobs_idempotency is missing expected column owner_token' }
	]))
	assert.match(line, /^\[jobs\] demos_jobs_tasks: postgres schema: demos_jobs_tasks is missing expected column traceparent; demos_jobs_idempotency: /)
	assert.match(line, /migrations\//)
	assert.equal(line.includes('\n'), false)
})
