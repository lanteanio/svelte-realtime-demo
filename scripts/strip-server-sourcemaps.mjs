import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SOURCE_MAP_COMMENT = /\r?\n\/\/# sourceMappingURL=[^\r\n]*\s*$/

/**
 * Remove `.map` files and trailing sourceMappingURL directives from the built
 * server output directory so production images do not ship server sourcemaps.
 *
 * @param {string} serverDir
 * @returns {{ removedMaps: number, bytesSaved: number }}
 */
export function stripServerSourcemaps(serverDir) {
	let removedMaps = 0
	let bytesSaved = 0

	/** @param {string} dir */
	function walk(dir) {
		let entries
		try {
			entries = readdirSync(dir, { withFileTypes: true })
		} catch {
			return
		}
		for (const entry of entries) {
			const full = join(dir, entry.name)
			if (entry.isDirectory()) {
				walk(full)
			} else if (entry.name.endsWith('.map')) {
				try {
					bytesSaved += readFileSync(full).byteLength
				} catch { /* ignore stat error */ }
				rmSync(full, { force: true })
				removedMaps++
			} else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
				const raw = readFileSync(full, 'utf8')
				if (SOURCE_MAP_COMMENT.test(raw)) {
					writeFileSync(full, raw.replace(SOURCE_MAP_COMMENT, '\n'), 'utf8')
				}
			}
		}
	}

	walk(serverDir)
	return { removedMaps, bytesSaved }
}
