import { json } from '@sveltejs/kit'
import { checkLiveness } from '$lib/server/readiness'

export function GET() {
	return json(checkLiveness(), {
		status: 200,
		headers: { 'cache-control': 'no-store' }
	})
}

export function HEAD() {
	return new Response(null, {
		status: 200,
		headers: { 'cache-control': 'no-store' }
	})
}
