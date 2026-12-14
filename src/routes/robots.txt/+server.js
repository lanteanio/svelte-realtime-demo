export function GET({ url }) {
	const configuredOrigin = process.env.ORIGIN?.replace(/\/+$/, '')
	const origin = configuredOrigin || url.origin
	const body = [
		'User-agent: *',
		'Allow: /',
		'Disallow: /api/',
		'',
		`Sitemap: ${origin}/sitemap.xml`,
		''
	].join('\n')

	return new Response(body, {
		headers: {
			'content-type': 'text/plain; charset=utf-8',
			'cache-control': 'public, max-age=3600'
		}
	})
}
