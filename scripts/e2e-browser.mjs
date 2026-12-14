const VALID_BROWSERS = new Set(['chromium', 'firefox', 'webkit', 'msedge'])

/**
 * Parse the E2E browser selector shared by Playwright and the local harness.
 * Defaults to Chromium when unset or empty and fails fast on unknown values.
 */
export function parseE2EBrowser(env = process.env) {
	const raw = (env.E2E_BROWSER ?? '').trim().toLowerCase()
	if (!raw) return 'chromium'
	if (!VALID_BROWSERS.has(raw)) {
		throw new Error(`Unsupported E2E_BROWSER "${env.E2E_BROWSER}". Expected chromium, firefox, webkit, or msedge.`)
	}
	return raw
}

/** Whether a URL points at a loopback HTTPS endpoint. */
export function isLoopbackHttpsURL(raw) {
	try {
		const url = new URL(raw)
		return url.protocol === 'https:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
	} catch {
		return false
	}
}

/**
 * Playwright project `use` overrides for the selected browser.
 * Firefox starts muted so local browser runs never emit sound.
 */
export function browserUseOptions(browser, { loopbackHttps = false } = {}) {
	if (browser === 'chromium') return { browserName: 'chromium' }
	if (browser === 'msedge') return { browserName: 'chromium', channel: 'msedge' }
	if (browser === 'firefox') {
		return {
			browserName: 'firefox',
			launchOptions: {
				firefoxUserPrefs: {
					'media.volume_scale': '0.0'
				}
			}
		}
	}
	if (browser === 'webkit') {
		return {
			browserName: 'webkit',
			...(loopbackHttps ? { ignoreHTTPSErrors: true } : {})
		}
	}
	throw new Error(`Unsupported browser: ${browser}`)
}

/**
 * WebKit drops Secure cookies over plain http even on loopback, while the
 * production app keeps its identity cookie Secure. Main and isolated runs in
 * WebKit terminate loopback TLS in the local harness instead of weakening the
 * app's cookie settings.
 */
export function needsLoopbackTls(browser, project) {
	return browser === 'webkit' && (project === 'main' || project === 'isolated')
}
