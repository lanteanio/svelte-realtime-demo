// realtime-allow-public -- this gallery demo is intentionally public.
/**
 * /demos/pagination: cursor-based load-more on a live stream.
 *
 * The pitch. A log feed with 200 entries, served in pages of 25. The
 * loader returns the paginated shape `{ data, hasMore, cursor }`;
 * the framework propagates `hasMore` to the client store and stamps
 * the cursor on the next subscribe envelope. The page calls
 * `logFeed.loadMore()` to advance, the framework merges the next
 * page into the existing list via `merge: 'crud'` keyed by id, the
 * UI reactively renders the longer list.
 *
 * Live updates compose: a new entry appended via `appendLogEntry`
 * publishes 'created' on the same topic, lands at the bottom of the
 * list regardless of which page boundaries the user has paged
 * through. The page renders the merged rows by sequence, so filling
 * an older page leaves live appends at the bottom.
 *
 * One headline primitive: paginated subscribe via the loader
 * returning `{ data, hasMore, cursor }` plus the client store's
 * `loadMore()` method.
 *
 * Storage is cluster-shared via a Redis LIST (chronological order;
 * oldest at index 0) plus a monotonically increasing sequence. The first
 * reader or writer seeds an empty list in one Redis operation. Appends
 * keep the newest visitor rows alongside the original seed.
 */

import { live, LiveError } from 'svelte-realtime/server'
import { TOPICS } from '$lib/server/topics'
import { publishToEveryScope } from '$lib/server/tenants'
import { paginationLog, recordDropped, recordPurge, recordRefusal } from '$lib/server/pagination'
import { PAGINATION_LOG_LIMITS } from '$lib/server/pagination-log'

const PAGE_SIZE = 25

// Adopt the list at worker boot, before a rolling legacy worker can acquire
// its old one-hour seed guard. Readers and writers retry after a Redis outage.
Promise.resolve().then(() => paginationLog().initialize()).catch(() => {})

function announceDeleted(ctx, ids) {
	for (const id of ids) {
		try { publishToEveryScope(ctx, TOPICS.demoPaginationLog, 'deleted', { id }) }
		catch (error) { console.error('[pagination] deletion publication failed', error?.name) }
	}
}

/** Clear visitor rows while keeping seed rows intact, bounding reply and publish volume to the visitor cap. */
export async function purge(ctx) {
	const started = performance.now()
	try {
		const { removed, count } = await paginationLog().purgeAppended()
		announceDeleted(ctx, removed)
		return { trimmed: count }
	} finally {
		recordPurge((performance.now() - started) / 1000)
	}
}

export const myPaginationState = live(async () => ({
	totalAtBoot: PAGINATION_LOG_LIMITS.seeded,
	pageSize: PAGE_SIZE,
	appendedCap: PAGINATION_LOG_LIMITS.appended,
	severities: ['info', 'warn', 'error']
}))

export const appendLogEntry = live(async (ctx, args) => {
	const severity = ['info', 'warn', 'error'].includes(args?.severity) ? args.severity : 'info'
	const message = typeof args?.message === 'string' && args.message.length > 0
		? args.message.slice(0, 200).toWellFormed()
		: 'manually appended entry'
	const { entry, removed, count } = await paginationLog().append({ ts: Date.now(), severity, message })
	recordDropped(count)
	announceDeleted(ctx, removed)
	if (!entry) {
		recordRefusal()
		throw new LiveError('FULL', 'The log is clearing old entries. Try again.')
	}
	publishToEveryScope(ctx, TOPICS.demoPaginationLog, 'created', entry)
	return entry
})

export const logFeed = live.stream(
	TOPICS.demoPaginationLog,
	(ctx) => {
		const offset = ctx.cursor?.offset
		const after = ctx.cursor?.after
		return paginationLog().page(Number.isSafeInteger(offset) && offset > 0 ? offset : 0, PAGE_SIZE,
			typeof after === 'string' && after.length <= 64 ? after : '')
	},
	{ merge: 'crud', key: 'id' }
)
