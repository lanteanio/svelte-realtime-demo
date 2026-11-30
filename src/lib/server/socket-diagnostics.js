import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { isDemoOrg } from './orgs.js'

const key = randomBytes(32)
const connections = new WeakMap()
const windows = new Map()
const WINDOW_MS = 5000
const MAX_SAMPLES = 8

/** Capture trusted metadata while the accepted socket is still usable. */
export function registerDiagnosticSocket(ws, platform) {
	const tenant = ws.getUserData?.()?.tenant
	const request = platform?.requestId
	connections.set(ws, {
		connection: randomUUID(),
		request: typeof request === 'string' && request.length > 0 && request.length <= 256
			? createHmac('sha256', key).update(request).digest('hex').slice(0, 24)
			: null,
		tenant: isDemoOrg(tenant) ? tenant : 'unscoped'
	})
}

function errorCategory(error) {
	switch (error?.code) {
		case 'WS_CLOSED': return 'socket_closed'
		case 'ECONNRESET': return 'connection_reset'
		case 'ECONNREFUSED': return 'dependency_unreachable'
		case 'ETIMEDOUT': return 'timeout'
		default: return 'unclassified'
	}
}

/** Labels come from the finite set of application hook call sites. */
export function reportSocketDiagnostic(label, ws, error, malformed = false) {
	const reason = malformed ? 'missing_message_type' : errorCategory(error)
	const bucket = label + '/' + reason
	const now = Date.now()
	let window = windows.get(bucket)
	let suppressed = 0
	if (!window || now - window.start >= WINDOW_MS) {
		suppressed = window?.suppressed ?? 0
		windows.set(bucket, window = { start: now, emitted: 0, suppressed: 0 })
	}
	if (window.emitted >= MAX_SAMPLES) { window.suppressed++; return }
	window.emitted++
	console.warn('[realtime] ' + label + ' degraded', {
		event: malformed ? 'realtime.frame.invalid' : 'realtime.hook.failure',
		operation: label,
		reason,
		...connections.get(ws),
		suppressed
	})
}
