const WRITE = `
redis.call('INCR', KEYS[2])
redis.call('SET', KEYS[1], ARGV[1])
local revision = redis.call('GET', KEYS[2])
if ARGV[2] ~= '' then
	redis.call('SET', KEYS[3], revision .. '\\n' .. ARGV[2], 'EX', 600)
else
	redis.call('DEL', KEYS[3])
end
return revision
`

// GET preserves the decimal revision: Lua converts INCR's integer reply to a
// double, losing exactness above 2^53. Keep the string in JavaScript as well.
// The value and revision must share one Redis operation.
export async function writeControl(client, key, value, changedBy = '') {
	return client.eval(WRITE, 3, key, key + ':revision', key + ':editor', String(value), changedBy)
}

export async function readControl(client, key) {
	const [value, revision, editor] = await client.mget(key, key + ':revision', key + ':editor')
	const prefix = `${revision}\n`
	const result = { value, revision: revision ?? '0' }
	// An older worker can still write the value and revision during rotation.
	// Never attribute that write to the preceding editor.
	return value !== null && editor?.startsWith(prefix)
		? { ...result, changedBy: editor.slice(prefix.length) }
		: result
}
