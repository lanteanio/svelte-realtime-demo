import { isAppWebSocket } from './helpers.js';

// Measure WebSocket payloads as delivered to the browser. Keep only counters,
// never the messages. Install before navigation so no socket is missed.
export function traffic(page, isUpdate) {
	const empty = () => ({ frames: 0, bytes: 0, binary: 0, largest: 0, textUpdates: 0 });
	let sent = empty();
	let received = empty();
	let opened = 0;
	let closed = 0;
	function count(total, payload) {
		const size = Buffer.byteLength(payload);
		total.frames++;
		total.bytes += size;
		total.largest = Math.max(total.largest, size);
		if (Buffer.isBuffer(payload)) total.binary++;
		else if (isUpdate(payload, total === sent ? 'sent' : 'received')) total.textUpdates++;
	}
	page.on('websocket', (ws) => {
		if (!isAppWebSocket(ws)) return;
		opened++;
		ws.on('close', () => closed++);
		ws.on('framesent', ({ payload }) => count(sent, payload));
		ws.on('framereceived', ({ payload }) => count(received, payload));
	});
	return () => {
		const sample = { sent, received, opened, closed };
		sent = empty();
		received = empty();
		opened = 0;
		closed = 0;
		return sample;
	};
}
