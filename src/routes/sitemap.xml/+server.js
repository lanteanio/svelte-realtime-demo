import { SITEMAP_PATHS } from '$lib/route-meta'

function escapeXml(value) {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&apos;')
}

export function GET({ url }) {
	const configuredOrigin = process.env.ORIGIN?.replace(/\/+$/, '')
	const origin = configuredOrigin || url.origin
	const entries = SITEMAP_PATHS.map((path) => {
		const loc = escapeXml(`${origin}${path}`)
		const priority = path === '/' ? '1.0' : '0.7'
		return `  <url>\n    <loc>${loc}</loc>\n    <changefreq>weekly</changefreq>\n    <priority>${priority}</priority>\n  </url>`
	}).join('\n')

	const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`
	return new Response(xml, {
		headers: {
			'content-type': 'application/xml; charset=utf-8',
			'cache-control': 'public, max-age=3600'
		}
	})
}
