import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { basename } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const specs = readdirSync(new URL('../e2e/', import.meta.url))
const cli = fileURLToPath(new URL('./cli.js', import.meta.resolve('@playwright/test/package.json')))
function discovered(project) {
	const result = spawnSync(process.execPath, [cli, 'test', '--list', '--reporter=json', `--project=${project}`], {
		cwd: root,
		encoding: 'utf8',
		timeout: 30_000,
		maxBuffer: 10 * 1024 * 1024,
		env: {
			...process.env,
			CI: '1',
			E2E_OPTIONAL_PROJECT: project,
			BASE_URL: 'http://127.0.0.1:4301',
			INSTANCE_B: 'http://127.0.0.1:4302',
			INSTANCE_C: 'http://127.0.0.1:4303',
			INSTANCE_D: 'http://127.0.0.1:4304',
			SCHEMA_ORDER_PROBE: '1'
		}
	})
	assert.ifError(result.error)
	assert.equal(result.status, 0, `${project} discovery failed: ${result.stderr}\n${result.stdout}`)
	const report = JSON.parse(result.stdout)
	assert.deepEqual(report.errors, [], project)
	function hasTests(suite) {
		return suite.specs.length > 0 || (suite.suites ?? []).some(hasTests)
	}
	// The outer suite names the discovered file; a test's source location can
	// point into a shared helper that declares tests for several entry files.
	return report.suites.filter(hasTests).map((suite) => basename(suite.file)).sort()
}

test('cluster runs all functional cluster specs and leaves measurement probes to diagnostics', () => {
	const cluster = discovered('cluster')
	const diagnostics = discovered('diagnostics')
	const functional = specs.filter(name => !name.startsWith('_') && name.endsWith('.cluster.spec.js'))
	assert.ok(functional.length > 0)
	for (const spec of functional) assert.ok(cluster.includes(spec), spec)
	assert.deepEqual(cluster.filter(name => name.startsWith('_')), [])
	assert.deepEqual(diagnostics, specs.filter(name => name.startsWith('_') && name.endsWith('.spec.js')).sort())
	// Cross-project contracts: probes must run somewhere, and network
	// admission must be checked on a single worker and across replicas.
	for (const file of specs.filter(name => /^cluster-.*probe\.spec\.js$/.test(name))) assert.ok(cluster.includes(file), file)
	assert.ok(cluster.includes('network-budget.spec.js'))
})

test('the field gate discovers the installed collector and HTTP contracts', () => {
	assert.deepEqual(discovered('field'), ['_field-performance.spec.js'])
})

test('the board hour runs only on explicit request', () => {
	assert.deepEqual(discovered('board-hour'), ['board-hour.observation.js'])
})

test('safe projects exclude all cluster files and diagnostic probes', () => {
	for (const project of ['main', 'isolated']) {
		const found = discovered(project)
		assert.ok(found.length > 0, `${project} must discover tests`)
		assert.ok(!found.includes('board-hour.observation.js'), project)
		if (project === 'main') assert.ok(found.includes('network-budget.spec.js'), 'network refusals are part of the merge gate')
		assert.deepEqual(found.filter((name) => name.startsWith('_') || name.endsWith('.cluster.spec.js') ||
			/^cluster-.*probe\.spec\.js$/.test(name)), [], project)
	}
})

test('E2E_BROWSER switches main and isolated while leaving server tiers in Chromium', async () => {
	const loadConfig = async (env) => {
		const prev = new Map()
		for (const [key, value] of Object.entries(env)) {
			prev.set(key, process.env[key])
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
		try {
			const mod = await import(`../../playwright.config.js?t=${Date.now()}-${Math.random()}`)
			return mod.default
		} finally {
			for (const [key, value] of prev.entries()) {
				if (value === undefined) delete process.env[key]
				else process.env[key] = value
			}
		}
	}

	const firefoxCfg = await loadConfig({ E2E_BROWSER: 'firefox', E2E_OPTIONAL_PROJECT: 'cluster', BASE_URL: 'http://127.0.0.1:4301' })
	const byName = (cfg) => Object.fromEntries((cfg.projects ?? []).map((p) => [p.name, p.use]))
	assert.equal(byName(firefoxCfg).main.browserName, 'firefox')
	assert.equal(byName(firefoxCfg).main.launchOptions?.firefoxUserPrefs?.['media.volume_scale'], '0.0')
	assert.equal(byName(firefoxCfg).isolated.browserName, 'firefox')
	assert.equal(byName(firefoxCfg).cluster.browserName, 'chromium')

	const edgeCfg = await loadConfig({ E2E_BROWSER: 'msedge', E2E_OPTIONAL_PROJECT: 'stress', BASE_URL: 'http://127.0.0.1:4301' })
	assert.equal(byName(edgeCfg).main.browserName, 'chromium')
	assert.equal(byName(edgeCfg).main.channel, 'msedge')
	assert.equal(byName(edgeCfg).isolated.channel, 'msedge')
	assert.equal(byName(edgeCfg).stress.browserName, 'chromium')
	assert.equal(byName(edgeCfg).stress.channel, undefined)

	const webkitCfg = await loadConfig({ E2E_BROWSER: 'webkit', E2E_OPTIONAL_PROJECT: 'destroyer', BASE_URL: 'https://127.0.0.1:4301' })
	assert.equal(byName(webkitCfg).main.browserName, 'webkit')
	assert.equal(byName(webkitCfg).main.ignoreHTTPSErrors, true)
	assert.equal(byName(webkitCfg).isolated.browserName, 'webkit')
	assert.equal(byName(webkitCfg).destroyer.browserName, 'chromium')
})
