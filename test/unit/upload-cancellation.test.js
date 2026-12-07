import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import { parseAst } from 'vite'
import { LiveError } from 'svelte-realtime/server'
import { publishToEveryScope } from '../../src/lib/server/tenants.js'

function uploadHandler({ chunks = [Buffer.from('sample')], chunkIdempotency = null, maxChunks = 1024, budget = Infinity } = {}) {
	const source = readFileSync(new URL('../../src/live/demos/upload.js', import.meta.url), 'utf8')
	const declaration = (/** @type {any} */ (parseAst(source))).body.find((node) => node.type === 'ExportNamedDeclaration'
		&& node.declaration?.declarations?.[0]?.id.name === 'uploadFile')
	const handler = declaration.declaration.declarations[0].init.arguments[0]
	const calls = { active: 0, stored: [], acquired: 0, commits: 0, aborts: 0, budgetTaken: 0, refusals: 0, files: [], published: [] }
	// Local hash bookkeeping under either name lands in calls.stored, so a
	// handler that keeps hashes per worker is caught whatever it calls.
	const keepLocally = (hash) => { calls.stored.push(hash); return true }
	const context = {
		LiveError, Buffer,
		MAX_FILENAME_LEN: 200, MAX_CHUNK_BYTES: 1024, MAX_FILE_BYTES: 4096, MAX_CHUNKS_PER_FILE: maxChunks,
		chunkIdempotency: chunkIdempotency && {
			acquire: async (hash) => {
				calls.acquired++
				const slot = await chunkIdempotency.acquire(hash)
				return slot.acquired
					? { acquired: true, commit: async () => { calls.commits++ }, abort: async () => { calls.aborts++ } }
					: slot
			}
		},
		takeChunkBudget: async () => ++calls.budgetTaken <= budget,
		chunkBudgetRefusals: { inc: () => { calls.refusals++ } },
		PUSH_EVENT: 'uploaded',
		TOPICS: { demoUploadFiles: 'files', demoUploadStats: 'stats' },
		publishToEveryScope,
		sha256Hex: (bytes) => createHash('sha256').update(bytes).digest('hex'),
		storeChunk: keepLocally, rememberChunk: keepLocally,
		beginUpload: () => calls.active++, endUpload: () => calls.active--,
		appendFile: async (file) => { calls.files.push(file); return [] },
		stripHashes: ({ hashes, ...file }) => file,
		statsSnapshot: async () => ({ fileCount: calls.files.length }),
		live: { notify: async () => {} }
	}
	const run = vm.runInNewContext(`(${source.slice(handler.start, handler.end)})`, context)
	const ctx = {
		user: { id: 'visitor', name: 'Visitor' },
		stream: (async function* () { yield* chunks })(),
		publish: (...args) => calls.published.push([null, ...args]),
		tenant: (id) => ({ publish: (...args) => calls.published.push([id, ...args]) })
	}
	return { run, calls, ctx }
}

test('upload cancellation uses abortSignal and releases the active slot', async () => {
	const h = uploadHandler()
	const controller = new AbortController()
	controller.abort()
	h.ctx.abortSignal = controller.signal
	await assert.rejects(h.run(h.ctx, { filename: 'sample.txt' }), { code: 'CANCELLED' })
	assert.equal(h.calls.active, 0)
	assert.equal(h.calls.stored.length, 0)
	assert.equal(h.calls.files.length, 0)
	assert.equal(h.calls.published.length, 0)
})

test('an active upload completes with only the public abortSignal field', async () => {
	const h = uploadHandler()
	h.ctx.abortSignal = new AbortController().signal
	const file = await h.run(h.ctx, { filename: 'sample.txt' })
	assert.equal(file.totalBytes, 6)
	assert.equal(h.calls.active, 0)
	assert.equal(h.calls.files.length, 1)
	assert.equal(h.calls.stored.length, 1)
	assert.deepEqual(
		h.calls.published.map(([scope, topic, event]) => [scope, topic, event]),
		[
			[null, 'files', 'created'],
			['acme', 'files', 'created'],
			['globex', 'files', 'created'],
			[null, 'stats', 'set'],
			['acme', 'stats', 'set'],
			['globex', 'stats', 'set']
		]
	)
})

const sharedStore = { acquire: async () => ({ acquired: true, commit: async () => {} }) }

test('with the shared chunk store, the worker keeps no hash of its own', async () => {
	const h = uploadHandler({ chunkIdempotency: sharedStore, chunks: [Buffer.from('a'), Buffer.from('b')] })
	h.ctx.abortSignal = new AbortController().signal
	const file = await h.run(h.ctx, { filename: 'sample.txt' })
	assert.equal(file.totalChunks, 2)
	assert.equal(h.calls.acquired, 2)
	assert.equal(h.calls.stored.length, 0)
})

test('an upload past the chunk cap is refused before the extra chunk reaches the store', async () => {
	const chunks = Array.from({ length: 9 }, (_, i) => Buffer.from([i]))
	const h = uploadHandler({ chunkIdempotency: sharedStore, chunks, maxChunks: 8 })
	h.ctx.abortSignal = new AbortController().signal
	await assert.rejects(h.run(h.ctx, { filename: 'tiny-chunks.bin' }), { code: 'VALIDATION', message: 'too many chunks (max 8)' })
	assert.equal(h.calls.acquired, 8)
	assert.equal(h.calls.files.length, 0)
	assert.equal(h.calls.published.length, 0)
	assert.equal(h.calls.active, 0)
})

test('a new chunk past the hourly budget is refused, its slot released, and no file kept', async () => {
	const chunks = Array.from({ length: 3 }, (_, i) => Buffer.from([i]))
	const h = uploadHandler({ chunkIdempotency: sharedStore, chunks, budget: 2 })
	h.ctx.abortSignal = new AbortController().signal
	await assert.rejects(h.run(h.ctx, { filename: 'late.bin' }), { code: 'RATE_LIMITED' })
	assert.deepEqual([h.calls.acquired, h.calls.commits, h.calls.aborts, h.calls.refusals], [3, 2, 1, 1])
	assert.equal(h.calls.files.length, 0)
	assert.equal(h.calls.published.length, 0)
	assert.equal(h.calls.active, 0)
})

test('a chunk the shared store already holds spends no budget', async () => {
	const seen = { acquire: async () => ({ acquired: false }) }
	const h = uploadHandler({ chunkIdempotency: seen, chunks: [Buffer.from('a'), Buffer.from('b')], budget: 0 })
	h.ctx.abortSignal = new AbortController().signal
	const file = await h.run(h.ctx, { filename: 'known.bin' })
	assert.equal(file.dedupedChunks, 2)
	assert.equal(h.calls.budgetTaken, 0)
})
