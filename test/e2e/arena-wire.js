import { expect } from '@playwright/test'
import { isAppWebSocket } from './helpers.js'
import { frameEvents } from './wire-frames.js'

// Observe the production binary path without changing negotiated capabilities.
// These test-only imports deliberately use the installed adapter's own decoder,
// resolved beside its public client entry, rather than copying the wire format.
const clientEntry = import.meta.resolve('svelte-adapter-uws/client')
const { parseBinaryFrame } = await import(new URL('./runtime/wire.js', clientEntry).href)
const { decodeSmooth, SmoothDecodeDict } = await import(new URL('./plugins/smooth/codec.js', clientEntry).href)

// Keep counts, not an unbounded frame transcript. Explicit remove delivery is
// the oracle: waiting for a small HUD count alone would also accept TTL expiry.
export function watchArena(page) {
	const record = { ownKey: '', ownSpawn: null, updates: new Map(), removes: new Map(), binaryFrames: 0, decodeErrors: 0, snapshotSize: 0 }
	const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1)
	function read(frame) {
		if (!frame || typeof frame !== 'object') return
		if (Array.isArray(frame)) { for (const item of frame) read(item); return }
		if (frame.type === 'batch' && Array.isArray(frame.events)) {
			read(frameEvents(frame))
			return
		}
		if (typeof frame.you === 'string' && Array.isArray(frame.states)) {
			record.ownKey = frame.you
			record.snapshotSize = frame.states.length
			const state = frame.states.find(row => row.key === frame.you)?.state
			if (Number.isFinite(state?.x) && Number.isFinite(state?.y)) record.ownSpawn = { x: state.x, y: state.y }
		}
		if (frame.topic === '__smooth:demos:arena:main') {
			if (frame.event === 'remove') count(record.removes, frame.data?.key)
			if (frame.event === 'update') count(record.updates, frame.data?.key)
			if (frame.event === 'update-batch') {
				for (const item of frame.data?.updates ?? []) count(record.updates, item.key)
			}
		}
		// Sync replies can be nested inside a batched RPC response.
		if (frame.data) read(frame.data)
		if (frame.batch) read(frame.batch)
	}
	page.on('websocket', (ws) => {
		if (!isAppWebSocket(ws)) return
		const topicIds = new Map()
		const dictionary = new SmoothDecodeDict()
		ws.on('framereceived', ({ payload }) => {
			if (typeof payload === 'string') {
				let frame
				try { frame = JSON.parse(payload) } catch { return }
				if (frame.type === 'wire-id') topicIds.set(frame.id, frame.topic)
				if (frame.type === 'wire-id-batch' && Array.isArray(frame.m)) {
					for (const id of frame.r ?? []) topicIds.delete(id)
					for (const [suffix, id] of frame.m) topicIds.set(id, (frame.p ?? '') + suffix)
				}
				if (frame.type === 'wire-id-retire') for (const id of frame.ids ?? []) topicIds.delete(id)
				read(frame)
				return
			}
			// Clock-sync pongs carry no topic data.
			if (payload[0] === 0x05 && payload.length === 17) return
			const frame = parseBinaryFrame(payload)
			if (!frame) { record.decodeErrors++; return }
			const topic = topicIds.get(frame.topicId)
			if (!topic?.startsWith('__smooth:')) return
			const decoded = decodeSmooth(frame.payload, dictionary, frame.schemaVersion)
			if (!decoded) { record.decodeErrors++; return }
			if (topic === '__smooth:demos:arena:main') record.binaryFrames++
			read({ topic, ...decoded })
		})
	})
	return record
}

// The own dot is visible at world centre before the initial sync applies.
// Read both coordinates in one browser turn so a new spawn cannot split them.
export async function waitForSpawn(page, wire) {
	await expect.poll(() => wire.ownSpawn, { message: 'join reply missing own position', timeout: 15_000 }).not.toBeNull()
	const spot = wire.ownSpawn
	await expect.poll(() => page.getByTestId('arena-me').evaluate(node => ({
		x: Number(node.dataset.x), y: Number(node.dataset.y)
	})), { message: 'own dot never reached its reported spawn', timeout: 15_000 }).toEqual(spot)
	return spot
}

export async function location(page, kind) {
	if (kind === 'visitor') {
		const dot = page.getByTestId('arena-me')
		return { x: Number(await dot.getAttribute('data-x')), y: Number(await dot.getAttribute('data-y')) }
	}
	const match = ((await page.getByTestId('arena-cam').textContent()) ?? '').match(/cam\s+(-?\d+),\s*(-?\d+)/)
	return match ? { x: Number(match[1]), y: Number(match[2]) } : { x: NaN, y: NaN }
}

export async function panTo(page, spot) {
	for (let i = 0; i < 40; i++) {
		const cam = await location(page, 'camera')
		if (Math.abs(cam.x - spot.x) > 80) await page.getByTestId(cam.x < spot.x ? 'arena-pan-right' : 'arena-pan-left').click()
		else if (Math.abs(cam.y - spot.y) > 80) await page.getByTestId(cam.y < spot.y ? 'arena-pan-down' : 'arena-pan-up').click()
		else return
	}
	throw new Error(`camera never reached ${spot.x}, ${spot.y}`)
}

