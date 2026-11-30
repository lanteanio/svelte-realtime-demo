import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'

// SvelteKit normally resolves the server aliases and the private environment.
// Use the real store module with only those imports resolved for plain Node.
export async function loadBoardDatabase(env = {}) {
	const file = new URL('../../src/lib/server/db.js', import.meta.url)
	const source = (await readFile(file, 'utf8'))
		.replace("from 'pg'", 'from ' + JSON.stringify(import.meta.resolve('pg')))
		.replace("from '$env/dynamic/private'", 'from ' + JSON.stringify('data:text/javascript,export const env=' + encodeURIComponent(JSON.stringify(env))))
		.replace(/from '\$lib\/server\/([^']+)'/g, (_, name) => 'from ' + JSON.stringify(new URL(name + '.js', file).href))
		.replace(/from '(\.\/[^']+)'/g, (_, name) => 'from ' + JSON.stringify(new URL(name, file).href))
	return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64') + '#' + randomUUID())
}
