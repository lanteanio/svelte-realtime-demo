/** Read up to limit UTF-8 bytes, including requests without Content-Length. */
export async function readBoundedText(request, limit, deadlineMs = 0) {
	if (Number(request.headers.get('content-length')) > limit) throw new RangeError('body too large')
	const reader = request.body?.getReader()
	if (!reader) throw new SyntaxError('missing body')
	const bytes = new Uint8Array(limit)
	let length = 0
	let timedOut = false
	const deadline = deadlineMs > 0 ? setTimeout(() => {
		timedOut = true
		void reader.cancel().catch(() => {})
	}, deadlineMs) : undefined
	try {
		for (;;) {
			const { value, done } = await reader.read()
			if (done) break
			if (value.byteLength > limit - length) {
				void reader.cancel().catch(() => {})
				throw new RangeError('body too large')
			}
			bytes.set(value, length)
			length += value.byteLength
		}
	} finally {
		clearTimeout(deadline)
		reader.releaseLock()
	}
	if (timedOut) throw new DOMException('Request body deadline exceeded', 'TimeoutError')
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))
	} catch { throw new SyntaxError('invalid UTF-8') }
}
