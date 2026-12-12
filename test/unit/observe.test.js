import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
const observer = fileURLToPath(new URL('../../scripts/observe.sh', import.meta.url)).replaceAll('\\', '/')

test('host sampling scrapes only the running app origin', () => {
	function sample(origin) {
		return spawnSync(bash, ['-c', `
			docker() {
				case "$*" in
					ps*) echo svelte-realtime-demo-app-1 ;;
					"exec svelte-realtime-demo-app-1 printenv ORIGIN") echo "$APP_ORIGIN" ;;
					"exec svelte-realtime-demo-app-1 printenv METRICS_SCRAPE_TOKEN") echo test-token ;;
				esac
			}
			ss() { :; }
			sleep() { exit 0; }
			curl() {
				read -r header
				[[ "$header" == "X-Scrape-Token: test-token" ]] || return 1
				printf 'target=%s\\n' "\${!#}" >&2
			}
			source "$1"
		`, 'sample', observer], {
			encoding: 'utf8', timeout: 15_000,
			env: { ...process.env, APP_ORIGIN: origin, DURATION: '60', METRICS_SCRAPE_TIMEOUT: '1' }
		})
	}
	const good = sample('https://demo.example.test')
	assert.equal(good.status, 0, good.stderr)
	assert.match(good.stderr, /target=https:\/\/demo\.example\.test\/metrics/)
	assert.ok(!(good.stdout + good.stderr).includes('test-token'))
	for (const origin of ['', 'http://example.test', 'https://x@y.test', 'https://example.test/path', 'https://example.test#x']) {
		const refused = sample(origin)
		assert.doesNotMatch(refused.stderr, /target=|test-token/)
		assert.match(refused.stderr, /origin/i)
	}
})
