/**
 * The shared todo list behind /demos/todos-rollback: one Redis hash keyed
 * by todo id.
 *
 * Each operation is one script. The cap is checked by the same call that
 * inserts, so replicas racing for the last slot cannot both take it; a
 * toggle only rewrites a todo that still exists, so it cannot bring back
 * one a concurrent remove or purge deleted; and remove and purge return
 * exactly what they deleted, so the 'deleted' events match the store.
 *
 * No `$lib` imports: the Redis integration suite runs this module directly.
 */

export const TODOS_LIMITS = Object.freeze({ todos: 200 })

// KEYS[1] todos. ARGV: id, todo JSON, cap. Re-adding an existing id
// replaces it without counting against the cap.
export const ADD_TODO = `
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 and redis.call('HLEN', KEYS[1]) >= tonumber(ARGV[3]) then
	return 'FULL'
end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
return 'OK'
`

// ARGV: id. Returns the updated todo, or nil when it no longer exists.
export const TOGGLE_TODO = `
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if not raw then return nil end
local ok, todo = pcall(cjson.decode, raw)
if not ok or type(todo) ~= 'table' then return nil end
todo.done = not todo.done
local updated = cjson.encode(todo)
redis.call('HSET', KEYS[1], ARGV[1], updated)
return updated
`

// ARGV: id. Returns the removed todo, or nil.
export const REMOVE_TODO = `
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if not raw then return nil end
redis.call('HDEL', KEYS[1], ARGV[1])
return raw
`

// Returns every removed todo.
export const PURGE_TODOS = `
local raws = redis.call('HVALS', KEYS[1])
redis.call('DEL', KEYS[1])
return raws
`

function parse(raw) {
	if (typeof raw !== 'string') return null
	try { return JSON.parse(raw) } catch { return null }
}

/**
 * @param {import('ioredis').Redis} client
 * @param {string} key
 */
export function createTodosStore(client, key, limits = TODOS_LIMITS) {
	return {
		/** Resolves 'OK', or 'FULL' when the list is at its cap. */
		async add(todo) {
			return /** @type {'OK' | 'FULL'} */ (await client.eval(ADD_TODO, 1, key, todo.id, JSON.stringify(todo), limits.todos))
		},
		/** Flip `done`; resolves the updated todo, or null when it is gone. */
		async toggle(id) {
			return parse(await client.eval(TOGGLE_TODO, 1, key, id))
		},
		/** Resolves the removed todo, or null when it was not there. */
		async remove(id) {
			return parse(await client.eval(REMOVE_TODO, 1, key, id))
		},
		/** Remove every todo; resolves the removed todos. */
		async purge() {
			const raws = /** @type {string[]} */ (await client.eval(PURGE_TODOS, 1, key))
			return raws.map(parse).filter((todo) => todo !== null)
		}
	}
}
