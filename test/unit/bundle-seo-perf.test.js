import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { stripServerSourcemaps } from '../../scripts/strip-server-sourcemaps.mjs'
import { createFirehoseInterest } from '../../src/lib/server/firehose-interest.js'
import { OG_IMAGE_HEIGHT, OG_IMAGE_WIDTH, ROUTE_META, SITEMAP_PATHS, resolveRouteMeta } from '../../src/lib/route-meta.js'
import { GET as getRobotsTxt } from '../../src/routes/robots.txt/+server.js'

test('stripServerSourcemaps deletes nested .map files and strips sourceMappingURL comments', () => {
	const dir = mkdtempSync(join(tmpdir(), 'strip-maps-'))
	try {
		mkdirSync(join(dir, 'chunks'), { recursive: true })
		writeFileSync(join(dir, 'index.js'), 'export const ok = 1\n//# sourceMappingURL=index.js.map\n')
		writeFileSync(join(dir, 'index.js.map'), '{"version":3,"sourcesContent":["x"]}')
		writeFileSync(join(dir, 'chunks', 'a.mjs'), 'export default 2\n//# sourceMappingURL=a.mjs.map')
		writeFileSync(join(dir, 'chunks', 'a.mjs.map'), '{"version":3}')

		const result = stripServerSourcemaps(dir)
		assert.equal(result.removedMaps, 2)
		assert.ok(result.bytesSaved > 40)
		assert.deepEqual(readdirSync(dir).sort(), ['chunks', 'index.js'])
		assert.deepEqual(readdirSync(join(dir, 'chunks')), ['a.mjs'])
		assert.equal(readFileSync(join(dir, 'index.js'), 'utf8'), 'export const ok = 1\n')
		assert.equal(readFileSync(join(dir, 'chunks', 'a.mjs'), 'utf8'), 'export default 2\n')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('firehose-interest graceMs keeps counter-resume/from-seq active across offline/pause windows and idles afterwards', async () => {
	let clock = 10_000
	let activeSubjects = () => []
	const counts = new Map()
	const interest = createFirehoseInterest({
		breaker: { state: 'healthy' },
		now: () => clock,
		createAggregator: (subjects) => {
			activeSubjects = subjects
			return {
				async activate() {},
				async deactivate() { counts.clear() },
				subscribersOf(topic) {
					for (const s of activeSubjects()) counts.set(s.topic, s.count)
					return counts.get(topic) ?? 0
				}
			}
		}
	})

	const counter = interest.firehose('demos:counter-resume', { graceMs: 90_000 })
	const ctx = { platform: {} }
	counter.hooks.onSubscribe(ctx, 'demos:counter:tick')
	await Promise.resolve()
	assert.equal(counter.observed(ctx), true)

	// Lone visitor disconnects (simulateOffline / Pause): stays active during 90s grace window.
	counter.hooks.onUnsubscribe(ctx, 'demos:counter:tick', 0)
	clock += 30_000
	assert.equal(counter.observed(ctx), true, 'must stay active 30s into offline/pause grace window')
	clock += 55_000
	assert.equal(counter.observed(ctx), true, 'must stay active 85s into offline/pause grace window')

	// After 90s grace expires, firehose idles cleanly to zero Redis writes.
	clock += 10_000
	assert.equal(counter.observed(ctx), false, 'must idle once 90s grace window expires')
})

test('every static demo route has a unique title and description and dynamic routes resolve cleanly', () => {
	const demoDirs = readdirSync(new URL('../../src/routes/demos', import.meta.url), { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => `/demos/${entry.name}`)

	const titles = new Set()
	const descriptions = new Set()
	for (const route of ['/', ...demoDirs]) {
		const meta = ROUTE_META[route]
		assert.ok(meta, `missing ROUTE_META entry for ${route}`)
		assert.ok(meta.title.length >= 15 && meta.title.length <= 75, `title length for ${route}: ${meta.title}`)
		assert.ok(meta.description.length >= 50 && meta.description.length <= 180, `description length for ${route}`)
		assert.equal(titles.has(meta.title), false, `duplicate title: ${meta.title}`)
		assert.equal(descriptions.has(meta.description), false, `duplicate description: ${meta.description}`)
		titles.add(meta.title)
		descriptions.add(meta.description)
	}
	assert.ok(SITEMAP_PATHS.length >= 35)

	const boardMeta = resolveRouteMeta('/board/team-retro', { board: { title: 'Team Retro' } })
	assert.match(boardMeta.title, /^Team Retro - Collaborative Board/)
	assert.equal(boardMeta.canonicalPath, '/board/team-retro')

	const chatMeta = resolveRouteMeta('/demos/chat/lobby-1')
	assert.match(chatMeta.title, /^Chat Room lobby-1/)
	assert.equal(chatMeta.canonicalPath, '/demos/chat/lobby-1')

	// Malformed percent sequences must not throw URIError during SSR.
	assert.equal(resolveRouteMeta('/board/%ZZ').canonicalPath, '/board/%ZZ')
	assert.equal(resolveRouteMeta('/demos/chat/%E0%A4%A').canonicalPath, '/demos/chat/%E0%A4%A')
})

test('robots.txt endpoint emits an absolute Sitemap URL', async () => {
	const res = await getRobotsTxt(/** @type {any} */ ({ url: new URL('https://demo.svelte-realtime.dev/robots.txt') }))
	assert.equal(res.status, 200)
	const text = await res.text()
	assert.match(text, /^Sitemap: https:\/\/[^\s]+\/sitemap\.xml$/m)
})

test('static/og.png is a real non-empty 1200x630 PNG and legacy PNG icons are removed', () => {
	const og = readFileSync(new URL('../../static/og.png', import.meta.url))
	assert.ok(og.byteLength > 10_000, `og.png must be non-empty, got ${og.byteLength} bytes`)
	// PNG signature + IHDR width/height big-endian at bytes 16..23
	assert.deepEqual([...og.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
	assert.equal(og.readUInt32BE(16), OG_IMAGE_WIDTH)
	assert.equal(og.readUInt32BE(20), OG_IMAGE_HEIGHT)

	const staticFiles = readdirSync(new URL('../../static', import.meta.url))
	assert.equal(staticFiles.includes('svelte_orange.png'), false, 'orphan svelte_orange.png should be deleted')
	assert.equal(staticFiles.includes('svelte_orange_logo_only.png'), false, 'replaced PNG favicon should be deleted')
	assert.equal(staticFiles.includes('Svelte_Logo.svg'), true)
})
