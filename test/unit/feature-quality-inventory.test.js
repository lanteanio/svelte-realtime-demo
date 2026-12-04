import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const inventory = readFileSync(join(root, 'FEATURE-QUALITY.md'), 'utf8')

function renderedRoutes(directory, route = '') {
	/** @type {string[]} */
	const routes = []
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.isDirectory()) routes.push(...renderedRoutes(join(directory, entry.name), route + '/' + entry.name))
		if (entry.name === '+page.svelte') routes.push(route || '/')
	}
	return routes
}

test('every rendered route has exactly one quality inventory entry and a checked-in browser fixture', () => {
	const rows = [...inventory.matchAll(/^\| `(\/[^\x60]*)` \| (.+) \| (.+) \|$/gm)]
	assert.deepEqual(rows.map(([, route]) => route).sort(), renderedRoutes(join(root, 'src/routes')).sort())
	for (const [, route, , evidence] of rows) {
		assert.match(evidence, /\]\(test\/e2e\/[^)]+\.spec\.js\)/, route)
	}
	for (const [, path] of inventory.matchAll(/\]\((test\/[^)]+)\)/g)) {
		assert.ok(statSync(join(root, path)).isFile(), path)
	}
})
