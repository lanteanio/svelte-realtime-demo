// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/upload - streaming file uploads with content-addressed
 * chunk dedup, on top of `live.upload`.
 *
 * The pitch: pick a file. The page hands it to `uploadFile(file, args)`
 * and the framework streams it server-side as a sequence of binary
 * chunks. The handler hashes each chunk (SHA-256), checks the redis
 * idempotency cache for that hash, stores fresh bytes once, reports
 * `dedup: true` for every cached hit. Re-uploading the same file
 * stores zero new bytes. On stream end, finalize records the file
 * and `live.notify({ userId }, ...)` fires a fire-and-forget push to
 * the user's most recently connected tab (last-write-wins locally and
 * through the cluster registry).
 *
 * Three primitives in one demo:
 *
 *  - live.upload(handler) - streaming upload primitive.
 *      Wire format is one 0x01 chunk frame per chunk plus a 0x02
 *      cancel frame; the handler consumes `for await chunk of
 *      ctx.stream`. Auto-discovers the adapter's `maxPayloadLength`
 *      (1MB default) and sizes the client pump to 90% of
 *      it; backpressure-paced via `conn.bufferedAmount`. Replaces the
 *      manual live.binary chunked-RPC pattern this demo originally
 *      shipped with.
 *
 *  - Content-addressed dedup via redis/idempotency: every chunk's
 *      SHA-256 is the cache key. First writer commits, repeat writers
 *      short-circuit to dedup. Cluster-wide cache - two workers
 *      uploading the same file in parallel still store each unique
 *      chunk exactly once.
 *
 *  - live.notify({ userId }, ...) - fire-and-forget delivery to the
 *      user's most recently connected socket. Counterpart to live.push for cases where the caller
 *      doesn't need a reply. Returns Promise<void>; never rejects on
 *      offline / timeout / handler-error - silent by design.
 *
 * Storage is in-memory only (see src/lib/server/upload.js). Capped at
 * 50MB total or 30 files, FIFO-evicted.
 */

import { createHash } from 'node:crypto'
import { live, LiveError } from 'svelte-realtime/server'
import { TOPICS } from '$lib/server/topics'
import { publishToEveryScope } from '$lib/server/tenants'
import {
	chunkIdempotency,
	chunkBudgetRefusals,
	takeChunkBudget,
	rememberChunk,
	listFiles,
	appendFile,
	removeFile,
	statsSnapshot,
	purgeMemory,
	purgeRedisChunks,
	beginUpload,
	endUpload,
	activeUploadCount,
	MAX_FILES,
	MAX_FILE_BYTES,
	MAX_CHUNK_BYTES,
	MAX_CHUNKS_PER_FILE,
	MAX_FILENAME_LEN
} from '$lib/server/upload'

const PUSH_EVENT = 'demos:upload:incoming'

function sha256Hex(bytes) {
	return createHash('sha256').update(bytes).digest('hex')
}

function stripHashes(file) {
	const { hashes, ...rest } = file
	return rest
}

/**
 * Page-load probe. Mirrors the my{Foo}State convention used elsewhere
 * in the gallery so the page can render limits without hard-coding
 * them. live.upload auto-discovers chunk size from the adapter's
 * maxPayloadLength on first round-trip; the page no longer needs to
 * know it.
 */
export const myUploadState = live(async () => ({
	maxFiles: MAX_FILES,
	maxFileBytes: MAX_FILE_BYTES,
	maxFilenameLen: MAX_FILENAME_LEN,
	idempotencyEnabled: chunkIdempotency !== null
}))

/**
 * The headline primitive. live.upload's handler signature is
 * `(ctx, ...args)`; ctx is augmented with:
 *   - ctx.stream  AsyncIterable<Uint8Array> yielding chunks in arrival order
 *   - ctx.abortSignal  AbortSignal that fires on cancel / disconnect / cap exceeded
 *   - ctx.upload  { id, total?, source }
 *
 * We hash each chunk as it arrives, route through the redis idempotency
 * cache, and either store fresh or report dedup. On stream end we
 * compute the file-level id from the concatenated hashes, append to
 * the in-memory index, fire publish + notify, and return the public
 * record (which the framework delivers to the client's await handle).
 *
 * Caps: 50MB per upload (the in-memory store's cap), 4 concurrent per
 * session (live.upload default), 64 buffered chunks before flow-control
 * kicks in. MAX_CHUNK_BYTES is a hard ceiling on any individual chunk,
 * and MAX_CHUNKS_PER_FILE on how many chunks one upload may carry: the
 * byte cap alone lets a client that sends tiny chunks multiply the hashing,
 * the idempotency keys and the hash list the file record keeps. The chunk
 * count is checked before a chunk reaches the store.
 */
export const uploadFile = live.upload(async (ctx, args) => {
	const filename = typeof args?.filename === 'string' ? args.filename.trim() : ''
	const mime = typeof args?.mime === 'string' ? args.mime.slice(0, 80) : 'application/octet-stream'
	if (filename.length === 0) throw new LiveError('VALIDATION', 'filename required')
	if (filename.length > MAX_FILENAME_LEN) {
		throw new LiveError('VALIDATION', `filename too long (max ${MAX_FILENAME_LEN})`)
	}

	const userId = ctx.user?.id ?? null
	const userName = ctx.user?.name ?? null

	// Mark in-flight so the upload purge cron defers while we're writing.
	// finally runs on every exit path (success, throw, signal abort) so
	// the counter cannot leak.
	beginUpload()
	try {
		const hashes = []
		let totalBytes = 0
		let dedupedChunks = 0

		for await (const chunk of ctx.stream) {
			if (ctx.abortSignal.aborted) break
			if (chunk.byteLength === 0) continue
			if (chunk.byteLength > MAX_CHUNK_BYTES) {
				throw new LiveError('VALIDATION', `chunk too large (max ${MAX_CHUNK_BYTES})`)
			}
			if (hashes.length >= MAX_CHUNKS_PER_FILE) {
				throw new LiveError('VALIDATION', `too many chunks (max ${MAX_CHUNKS_PER_FILE})`)
			}

			const hash = sha256Hex(chunk)
			let dedup = false

			if (chunkIdempotency) {
				// The shared store is the record of seen hashes; this worker keeps none.
				const slot = await chunkIdempotency.acquire(hash)
				if (slot.acquired) {
					// Only a chunk that creates a key spends the hourly budget, so a
					// dedup hit is free. Past the budget the new slot is released,
					// and the refused chunk leaves no key behind.
					if (!(await takeChunkBudget())) {
						await slot.abort().catch(() => {})
						chunkBudgetRefusals.inc()
						throw new LiveError('RATE_LIMITED', 'This demo stores a limited number of new upload chunks per hour and that budget is spent; try again after the hour turns')
					}
					await slot.commit({ stored: true, byteLength: chunk.byteLength })
				} else {
					dedup = true
				}
			} else {
				if (!rememberChunk(hash)) dedup = true
			}

			hashes.push(hash)
			totalBytes += chunk.byteLength
			if (dedup) dedupedChunks++
		}

		if (ctx.abortSignal.aborted) {
			throw new LiveError('CANCELLED', 'upload cancelled')
		}
		if (hashes.length === 0) {
			throw new LiveError('VALIDATION', 'empty upload')
		}
		if (totalBytes > MAX_FILE_BYTES) {
			throw new LiveError('VALIDATION', `file too large (max ${MAX_FILE_BYTES} bytes)`)
		}

		const fileId = sha256Hex(Buffer.from(hashes.join(''), 'utf8'))
		const record = {
			id: fileId,
			filename,
			mime,
			totalBytes,
			totalChunks: hashes.length,
			dedupedChunks,
			hashes,
			userId,
			userName,
			uploadedAt: Date.now()
		}

		const evictedIds = await appendFile(record)

		for (const evictedId of evictedIds) {
			publishToEveryScope(ctx, TOPICS.demoUploadFiles, 'deleted', { id: evictedId })
		}
		const publicRecord = stripHashes(record)
		publishToEveryScope(ctx, TOPICS.demoUploadFiles, 'created', publicRecord)
		publishToEveryScope(ctx, TOPICS.demoUploadStats, 'set', await statsSnapshot())

		if (userId) {
			live.notify(
				{ userId },
				PUSH_EVENT,
				{
					fileId: record.id,
					filename: record.filename,
					totalBytes: record.totalBytes,
					dedupedChunks: record.dedupedChunks,
					totalChunks: record.totalChunks,
					uploadedAt: record.uploadedAt,
					senderRequestId: ctx.requestId ?? null
				}
			)
		}

		return publicRecord
	} finally {
		endUpload()
	}
}, {
	maxSize: MAX_FILE_BYTES,
	maxConcurrentPerSession: 4,
	maxBufferedChunks: 64
})

/**
 * Wipe in-memory files + chunks AND the redis chunk idempotency keys.
 * Unlike clearFiles below (which keeps the Redis cache so a test can
 * still assert dedup), purge is the public-deployment cleanup: nothing
 * the user uploaded survives. Chunk bytes are reproducible per-hash,
 * so dropping the cache only forfeits the cross-restart dedup short-
 * circuit - real correctness is unaffected.
 *
 * Skip-if-busy: an upload mid-stream has staged chunks in memory + a
 * cluster-shared Redis idempotency receipt for each. Clearing both
 * would yank already-committed chunks from under the handler, leaving
 * a file record on finalize that references missing bytes. So when
 * activeUploadCount() > 0 we defer to the next 5-min tick. Bounded by
 * MAX_CONSECUTIVE_SKIPS so a sustained upload-attack can't starve the
 * purge - after ~30min of skips we force-wipe regardless.
 */
const MAX_CONSECUTIVE_SKIPS = 6
let _consecutiveSkips = 0

export async function purge(ctx) {
	const active = activeUploadCount()
	if (active > 0 && _consecutiveSkips < MAX_CONSECUTIVE_SKIPS) {
		_consecutiveSkips++
		return { skipped: true, activeUploads: active, skipsSoFar: _consecutiveSkips }
	}
	const forced = active > 0
	_consecutiveSkips = 0
	const ids = await purgeMemory()
	for (const id of ids) {
		publishToEveryScope(ctx, TOPICS.demoUploadFiles, 'deleted', { id })
	}
	publishToEveryScope(ctx, TOPICS.demoUploadStats, 'set', await statsSnapshot())
	const redisDeleted = await purgeRedisChunks()
	return forced
		? { files: ids.length, redisKeys: redisDeleted, forced: true, activeUploads: active }
		: { files: ids.length, redisKeys: redisDeleted }
}

/**
 * Test-only escape hatch. Wipes the in-memory file list so e2e tests
 * start from a known-empty state. The redis idempotency keys are
 * intentionally NOT cleared - the dedup assertion in test 3 depends
 * on a prior upload's chunk hashes still being cached.
 */
export const clearFiles = live(async (ctx) => {
	const files = await listFiles()
	const ids = files.map((f) => f.id)
	for (const id of ids) {
		await removeFile(id)
		publishToEveryScope(ctx, TOPICS.demoUploadFiles, 'deleted', { id })
	}
	publishToEveryScope(ctx, TOPICS.demoUploadStats, 'set', await statsSnapshot())
	return { ok: true, cleared: ids.length }
})

/**
 * Live stream of finalized files. `merge: 'crud'` keyed by id so the
 * page sees per-file create / delete events rather than full set
 * replaces.
 */
export const uploadedFiles = live.stream(
	TOPICS.demoUploadFiles,
	async () => (await listFiles()).map(stripHashes),
	{ merge: 'crud', key: 'id' }
)

/**
 * Live stream of storage stats. `merge: 'set'` because the snapshot
 * is small and replace-each-tick is the natural shape.
 */
export const uploadStats = live.stream(
	TOPICS.demoUploadStats,
	async () => statsSnapshot(),
	{ merge: 'set' }
)
