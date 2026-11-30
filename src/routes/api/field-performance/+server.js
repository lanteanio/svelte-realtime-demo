import { error } from '@sveltejs/kit'
import { redis } from '$lib/server/redis'
import {
	fieldPerformanceEnabled,
	readFieldPerformanceBody,
	readFieldPerformanceDay,
	recordFieldPerformanceSample
} from '$lib/server/field-performance'

function enabled() {
	if (!fieldPerformanceEnabled()) error(404, 'Not found')
}

export async function POST({ request }) {
	enabled()
	if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') error(415, 'Expected JSON')
	let admitted
	try {
		admitted = await recordFieldPerformanceSample(redis.redis, await readFieldPerformanceBody(request))
	} catch (cause) {
		if (cause?.code === 'FIELD_PERFORMANCE_TOO_LARGE') error(413, 'Sample too large')
		if (cause?.code === 'FIELD_PERFORMANCE_INVALID') error(400, 'Invalid sample')
		error(503, 'Collection unavailable')
	}
	// The budget is shared by every sender, so a refusal says nothing about
	// this one; a client that retries a minute later may be counted.
	if (!admitted) return new Response(null, { status: 429, headers: { 'retry-after': '60' } })
	return new Response(null, { status: 202 })
}

export async function GET({ request, url }) {
	enabled()
	const expected = process.env.METRICS_SCRAPE_TOKEN
	if (expected && request.headers.get('x-scrape-token') !== expected) error(401, 'Unauthorized')
	const day = url.searchParams.get('date') ?? new Date().toISOString().slice(0, 10)
	try {
		return Response.json(await readFieldPerformanceDay(redis.redis, day), {
			headers: { 'cache-control': 'private, no-store' }
		})
	} catch (cause) {
		if (cause?.code === 'FIELD_PERFORMANCE_INVALID') error(400, 'Invalid date')
		error(503, 'Export unavailable')
	}
}
