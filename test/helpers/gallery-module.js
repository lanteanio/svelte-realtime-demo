import { readFileSync } from 'node:fs'
import { parseAst } from 'vite'

// Evaluate gallery declarations without opening the app's database clients.
export async function evalModule(relativePath, deps) {
	let source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
	for (const item of (/** @type {any} */ (parseAst(source))).body.filter((node) => node.type === 'ImportDeclaration').reverse()) {
		source = source.slice(0, item.start) + source.slice(item.end)
	}
	const key = `sharedGalleryTest_${crypto.randomUUID()}`
	globalThis[key] = deps
	try {
		return await import('data:text/javascript;base64,' + Buffer.from(`const {${Object.keys(deps).join(',')}} = globalThis[${JSON.stringify(key)}]\n${source}`).toString('base64'))
	} finally {
		delete globalThis[key]
	}
}
