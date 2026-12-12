const ERROR_NAME_MAX = 64
const ERROR_MESSAGE_MAX = 200
const ERROR_CODE_MAX = 64

/** Cut to `max` UTF-16 units without leaving half of a surrogate pair. */
function clip(value, max) {
	if (value.length <= max) return value
	const out = value.slice(0, max)
	const last = out.charCodeAt(max - 1)
	return last >= 0xd800 && last <= 0xdbff ? out.slice(0, -1) : out
}

/**
 * The part of a failed task's stored error that goes out on the public jobs
 * stream: its name, its message and a string code, each cut to a fixed
 * length. The runner persists the Error with its stack, and depending on
 * its options and the error's size also a cause and `truncated` or
 * `unserialisable` markers; none of that leaves the server. The page
 * renders the message; the name and code are there for anyone reading the
 * stream. A stack would show every visitor the build's chunk paths and the
 * runner's internal call chain.
 */
export function publicError(error) {
	if (!error || typeof error !== 'object') return null
	const out = {
		name: typeof error.name === 'string' ? clip(error.name, ERROR_NAME_MAX) : 'Error',
		message: typeof error.message === 'string' ? clip(error.message, ERROR_MESSAGE_MAX) : ''
	}
	if (typeof error.code === 'string') out.code = clip(error.code, ERROR_CODE_MAX)
	return out
}
