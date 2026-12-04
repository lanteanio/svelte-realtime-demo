// Let the real document load, then clear its cookie before hydration opens
// the socket. Fulfilling the document from Playwright changes its network
// address space in Chromium and blocks the socket outright.
export async function skipVisitorCookie(page) {
	await page.route('**/_app/immutable/entry/start.*.js', async (route) => {
		await page.context().clearCookies({ name: 'identity' })
		await route.continue()
	}, { times: 1 })
}
