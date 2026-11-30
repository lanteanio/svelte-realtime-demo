/** Shared Redis hash for /demos/todos-rollback. */
export const TODOS_LIMITS = Object.freeze({ todos: 200 })

const ADD_TODO = `
if redis.call('HEXISTS', KEYS[1], ARGV[1]) ~= 0 then return 'EXISTS' end
if redis.call('HLEN', KEYS[1]) >= tonumber(ARGV[3]) then return 'FULL' end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
return 'OK'
`

// JavaScript can read all JSON previously written by this demo, including
// escaped lone surrogates. Commit the edit only to the exact value it read.
const CHANGE_TODO = `
if redis.call('HGET', KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
if ARGV[3] then redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
else redis.call('HDEL', KEYS[1], ARGV[1]) end
return 1
`

// An old release could exceed the cap. Even then, each loader and cleanup
// receives at most one batch. A normal clear removes the whole current hash.
const READ_ROWS = `
local size = redis.call('HLEN', KEYS[1])
local cap = tonumber(ARGV[1])
local rows
if size > cap then rows = redis.call('HRANDFIELD', KEYS[1], cap, 'WITHVALUES')
else rows = redis.call('HGETALL', KEYS[1]) end
`

const PURGE_TODOS = READ_ROWS + `
for i = 1, #rows, 2 do redis.call('HDEL', KEYS[1], rows[i]) end
return {rows, size - #rows / 2}
`

function parse(raw) {
	try {
		const todo = JSON.parse(raw)
		return typeof todo?.id === 'string' ? todo : null
	} catch { return null }
}

/**
 * @param {import('ioredis').Redis} client
 * @param {string} key
 */
export function createTodosStore(client, key, limits = TODOS_LIMITS) {
	async function change(id, remove) {
		for (let attempt = 0; attempt < 16; attempt++) {
			const raw = await client.hget(key, id)
			if (raw === null) return null
			const todo = parse(raw)
			// Old hash fields containing lone surrogates were UTF-8 encoded
			// by the Redis client. Match the logical id in the stored value.
			if (todo && todo.id !== id) return null
			if (!todo && !remove) return null
			const next = remove ? todo ?? { id } : { ...todo, done: !todo.done }
			const args = remove ? [id, raw] : [id, raw, JSON.stringify(next)]
			if (await client.eval(CHANGE_TODO, 1, key, ...args)) return next
		}
		return false
	}
	return {
		async list() {
			const rows = /** @type {string[]} */ (await client.eval(READ_ROWS + 'return rows', 1, key, limits.todos))
			const todos = []
			for (let i = 1; i < rows.length; i += 2) {
				const todo = parse(rows[i])
				if (todo) todos.push(todo)
			}
			return todos
		},
		async add(todo) {
			return /** @type {'OK' | 'EXISTS' | 'FULL'} */ (await client.eval(ADD_TODO, 1, key, todo.id, JSON.stringify(todo), limits.todos))
		},
		toggle(id) { return change(id, false) },
		remove(id) { return change(id, true) },
		async purge() {
			const [rows, remaining] = /** @type {[string[], number]} */ (await client.eval(PURGE_TODOS, 1, key, limits.todos))
			const removed = []
			for (let i = 0; i < rows.length; i += 2) removed.push(parse(rows[i + 1]) ?? { id: rows[i] })
			return { removed, remaining }
		}
	}
}
