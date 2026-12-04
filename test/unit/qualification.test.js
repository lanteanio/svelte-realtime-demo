import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import {
	COPY_NAME,
	InputError,
	PACKAGE_NAMES,
	SCENARIOS,
	abandonedCopies,
	buildReport,
	checkTarball,
	copyName,
	digestsOf,
	exportSteps,
	installProblems,
	parseArguments,
	parseCandidates,
	readHarnessRun,
	readPlaywrightReport,
	readTap,
	scenarioError,
	scenarioFromHarnessRun,
	scenarioFromNodeTests,
	selectScenarios,
	tarballManifest,
	withTapReport
} from '../../scripts/qualification.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))

// ---------------------------------------------------------------------------
// candidates file
// ---------------------------------------------------------------------------

const INTEGRITY = `sha512-${'A'.repeat(86)}==`

function entry(name, overrides = {}) {
	return {
		name,
		version: '0.6.0-next.98',
		commit: 'a'.repeat(40),
		tarball: `${name}-0.6.0-next.98.tgz`,
		integrity: INTEGRITY,
		shasum: 'b'.repeat(40),
		...overrides
	}
}

/** A well-formed file, as an object a test can break in one place. */
function candidatesFile() {
	return { schemaVersion: 1, packages: PACKAGE_NAMES.map((name) => entry(name)) }
}

function refuses(file, pattern) {
	const text = typeof file === 'string' ? file : JSON.stringify(file)
	assert.throws(() => parseCandidates(text), (error) => {
		assert.ok(error instanceof InputError, `expected an InputError, got ${error}`)
		assert.match(error.message, pattern)
		return true
	})
}

test('a candidates file yields the three packages with every field it lists', () => {
	const file = candidatesFile()
	file.packages[0].version = '0.6.0-next.98'
	file.packages[1].version = '0.6.0-next.66'
	file.packages[2].version = '1.0.0'
	assert.deepEqual(parseCandidates(JSON.stringify(file)), file.packages)
})

test('packages listed in another order come back in publish order', () => {
	const file = candidatesFile()
	file.packages.reverse()
	assert.deepEqual(parseCandidates(JSON.stringify(file)).map((candidate) => candidate.name), [
		'svelte-adapter-uws', 'svelte-adapter-uws-extensions', 'svelte-realtime'
	])
})

test('keys the reader does not name are ignored, at the top level and inside a package', () => {
	const file = candidatesFile()
	const expected = structuredClone(file.packages)
	Object.assign(file, { packedWith: { node: 'v24.0.0', npm: '11.0.0', platform: 'linux-x64' }, note: 'x' })
	Object.assign(file.packages[1], { unpackedSize: 4096, files: 12 })
	// Neither refused nor passed through: the result holds the named keys only.
	assert.deepEqual(parseCandidates(JSON.stringify(file)), expected)
})

test('a file that is not JSON, or not an object, is refused', () => {
	refuses('{ "schemaVersion": 1,', /not valid JSON/)
	refuses('[]', /must hold a JSON object/)
	refuses('null', /must hold a JSON object/)
})

test('any schemaVersion other than 1 is refused by name', () => {
	for (const schemaVersion of [2, 0, '1', null]) refuses({ ...candidatesFile(), schemaVersion }, /^schemaVersion: expected 1/)
	const { schemaVersion, ...without } = candidatesFile()
	assert.equal(schemaVersion, 1)
	refuses(without, /^schemaVersion: expected 1, got nothing/)
})

test('packages must be an array of objects', () => {
	refuses({ schemaVersion: 1 }, /^packages: expected an array, got nothing/)
	refuses({ schemaVersion: 1, packages: {} }, /^packages: expected an array/)
	const file = candidatesFile()
	file.packages[1] = /** @type {any} */ ('svelte-adapter-uws-extensions')
	refuses(file, /^packages\[1\]: expected an object/)
})

test('a missing package is refused, naming the package', () => {
	for (const [index, name] of PACKAGE_NAMES.entries()) {
		const file = candidatesFile()
		file.packages.splice(index, 1)
		refuses(file, new RegExp(`^packages: no entry for ${name}$`))
	}
	refuses({ schemaVersion: 1, packages: [] }, /^packages: no entry for svelte-adapter-uws$/)
})

test('a package listed twice is refused at its second entry', () => {
	const file = candidatesFile()
	file.packages[2] = entry('svelte-adapter-uws')
	refuses(file, /^packages\[2\]\.name: svelte-adapter-uws is listed more than once$/)
})

test('a package that is not one of the three is refused, alone or as a fourth', () => {
	const file = candidatesFile()
	file.packages[0] = entry('left-pad')
	refuses(file, /^packages\[0\]\.name: "left-pad" is not one of svelte-adapter-uws, /)
	const extra = candidatesFile()
	extra.packages.push(entry('svelte-realtime-devtools'))
	refuses(extra, /^packages\[3\]\.name: "svelte-realtime-devtools" is not one of /)
})

test('each named field is required', () => {
	for (const key of ['name', 'version', 'commit', 'tarball', 'integrity', 'shasum']) {
		const file = candidatesFile()
		delete file.packages[1][key]
		refuses(file, new RegExp(`^packages\\[1\\]\\.${key}: missing$`))
	}
})

test('a malformed integrity is refused by field', () => {
	const malformed = [
		`sha512-${'A'.repeat(86)}`, // padding dropped
		`sha512-${'A'.repeat(85)}==`, // one character short
		`sha512-${'A'.repeat(87)}==`, // one character long
		`sha256-${'A'.repeat(86)}==`, // another algorithm
		`sha512-${'A'.repeat(85)}*==`, // not base64
		`${'A'.repeat(86)}==`, // no algorithm
		'',
		42
	]
	for (const integrity of malformed) {
		const file = candidatesFile()
		file.packages[2].integrity = /** @type {any} */ (integrity)
		refuses(file, /^packages\[2\]\.integrity: expected sha512- followed by 88 base64 characters, got /)
	}
})

test('a malformed commit, shasum, version or tarball is refused by field', () => {
	const cases = {
		commit: ['a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40), 'b1d8dd6'],
		shasum: ['b'.repeat(39), 'B'.repeat(40), ''],
		version: ['next', '0.6', 'v0.6.0', '0.6.0 ', ''],
		tarball: ['', '   ', 7, null]
	}
	for (const [key, values] of Object.entries(cases)) {
		for (const value of values) {
			const file = candidatesFile()
			file.packages[0][key] = value
			refuses(file, new RegExp(`^packages\\[0\\]\\.${key}: expected `))
		}
	}
})

// ---------------------------------------------------------------------------
// tarballs
// ---------------------------------------------------------------------------

/** One file in ustar form: a header block, then the content padded to a block. */
function tarFile(name, content, type = '0') {
	const body = Buffer.from(content)
	const header = Buffer.alloc(512)
	header.write(name, 0, 100)
	header.write('0000644\0', 100)
	header.write('0000000\0', 108)
	header.write('0000000\0', 116)
	header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124)
	header.write('00000000000\0', 136)
	header.write('        ', 148)
	header.write(type, 156)
	header.write('ustar\0' + '00', 257)
	const sum = header.reduce((total, byte) => total + byte, 0)
	header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
	const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512)
	body.copy(padded)
	return Buffer.concat([header, padded])
}

/**
 * Write a .tgz into a temp directory and hand its bytes, as read back from
 * disk, to `body`.
 */
function withTarball(files, body) {
	const dir = mkdtempSync(join(tmpdir(), 'srd qualify test-'))
	try {
		const path = join(dir, 'candidate.tgz')
		writeFileSync(path, gzipSync(Buffer.concat([...files, Buffer.alloc(1024)])))
		return body(readFileSync(path))
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

const MANIFEST = JSON.stringify({ name: 'svelte-realtime', version: '0.6.0-next.98', main: 'index.js' })
/** A package as npm pack lays it out, with manifests that are not the package's own around it. */
const PACKED = [
	tarFile('package/', '', '5'),
	tarFile('package/lib/package.json', JSON.stringify({ name: 'decoy-nested', version: '9.9.9' })),
	tarFile('package/README.md', 'x'.repeat(700)),
	tarFile('package/package.json', MANIFEST),
	tarFile('other/package.json', JSON.stringify({ name: 'decoy-sibling', version: '9.9.9' }))
]

test('digests are the sha512 as an integrity string and the sha1 in hex', () => {
	// Published test vectors for the three-byte message "abc".
	assert.deepEqual(digestsOf(Buffer.from('abc')), {
		integrity: 'sha512-3a81oZNherrMQXNJriBBMRLm+k6JqX6iCp7u5ktV05ohkpkqJ0/BqDa6PCOj/uu9RU1EI2Q86A4qmslPpUyknw==',
		shasum: 'a9993e364706816aba3e25717850c26c9cd0d89d'
	})
})

test('the digests of a tarball are those of its bytes on disk, and change with any byte', () => {
	withTarball(PACKED, (bytes) => {
		const digests = digestsOf(bytes)
		assert.match(digests.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/)
		assert.match(digests.shasum, /^[0-9a-f]{40}$/)
		// The integrity decodes to the 64 bytes of a sha512, not to a hex string of one.
		assert.equal(Buffer.from(digests.integrity.slice('sha512-'.length), 'base64').length, 64)
		assert.deepEqual(digestsOf(Buffer.from(bytes)), digests)
		const altered = Buffer.from(bytes)
		altered[altered.length - 1] ^= 1
		assert.notEqual(digestsOf(altered).integrity, digests.integrity)
		assert.notEqual(digestsOf(altered).shasum, digests.shasum)
	})
})

test('the manifest read from a tarball is package/package.json and no other package.json', () => {
	withTarball(PACKED, (bytes) => {
		assert.deepEqual(tarballManifest(bytes), JSON.parse(MANIFEST))
	})
})

test('a manifest longer than one tar block is read whole', () => {
	const long = JSON.stringify({ name: 'svelte-realtime', version: '0.6.0-next.98', files: Array.from({ length: 200 }, (_, index) => `file-${index}.js`) })
	assert.ok(long.length > 1024)
	withTarball([tarFile('package/package.json', long), tarFile('package/after.js', 'after')], (bytes) => {
		assert.deepEqual(tarballManifest(bytes), JSON.parse(long))
	})
})

test('a file that is not a packed package is refused', () => {
	assert.throws(() => tarballManifest(Buffer.from('not a gzip stream')), (error) => error instanceof InputError && /not a gzip archive/.test(error.message))
	assert.throws(() => tarballManifest(gzipSync(Buffer.from('gzip, but no tar inside'.repeat(40)))), (error) => error instanceof InputError && /not a tar archive/.test(error.message))
	withTarball([tarFile('package/index.js', 'export {}')], (bytes) => {
		assert.throws(() => tarballManifest(bytes), (error) => error instanceof InputError && /holds no package\/package\.json/.test(error.message))
	})
	withTarball([tarFile('package/package.json', '{ "name": ')], (bytes) => {
		assert.throws(() => tarballManifest(bytes), (error) => error instanceof InputError && /not valid JSON/.test(error.message))
	})
	// A directory of that name is not the manifest.
	withTarball([tarFile('package/package.json', '', '5')], (bytes) => {
		assert.throws(() => tarballManifest(bytes), /holds no package\/package\.json/)
	})
})

test('a tarball is accepted only when digests, name and version all match its candidate', () => {
	withTarball(PACKED, (bytes) => {
		const candidate = entry('svelte-realtime', { tarball: 'candidate.tgz', ...digestsOf(bytes) })
		checkTarball(candidate, bytes)

		const refusesTarball = (overrides, pattern) => {
			assert.throws(() => checkTarball({ ...candidate, ...overrides }, bytes), (error) => {
				assert.ok(error instanceof InputError, `expected an InputError, got ${error}`)
				assert.match(error.message, pattern)
				return true
			})
		}
		// One character of the integrity flipped, as a mistyped or stale file would have it.
		const flipped = candidate.integrity.replace(/.(?===$)/, (last) => (last === 'A' ? 'B' : 'A'))
		assert.notEqual(flipped, candidate.integrity)
		refusesTarball({ integrity: flipped }, /^svelte-realtime: integrity mismatch\. candidate\.tgz is sha512-/)
		refusesTarball({ shasum: 'c'.repeat(40) }, /^svelte-realtime: shasum mismatch\. candidate\.tgz is [0-9a-f]{40}, the candidates file says c{40}$/)
		refusesTarball({ version: '0.6.0-next.99' }, /^svelte-realtime: version mismatch\. The package\.json inside candidate\.tgz says "0\.6\.0-next\.98", the candidates file says "0\.6\.0-next\.99"$/)
		refusesTarball({ name: 'svelte-adapter-uws' }, /^svelte-adapter-uws: name mismatch\. The package\.json inside candidate\.tgz says "svelte-realtime"/)
	})
})

// ---------------------------------------------------------------------------
// what is installed in the copy
// ---------------------------------------------------------------------------

function provenInstall() {
	const candidates = PACKAGE_NAMES.map((name, index) => entry(name, { integrity: `sha512-${String(index).repeat(86)}==` }))
	/** @type {{ packages: Record<string, Record<string, any>> }} */
	const lock = {
		packages: {
			'': { name: 'svelte-realtime-demo' },
			...Object.fromEntries(candidates.map(({ name, version, integrity }) => [
				`node_modules/${name}`, { version, resolved: `file:../${name}.tgz`, integrity }
			])),
			'node_modules/svelte': { version: '5.55.7', integrity: 'sha512-x' }
		}
	}
	const installed = Object.fromEntries(candidates.map(({ name, version }) => [name, version]))
	return { candidates, lock, installed }
}

test('an install is proven when each candidate is at the top level at its version and integrity', () => {
	const { candidates, lock, installed } = provenInstall()
	assert.deepEqual(installProblems(candidates, lock, installed), [])
})

test('an install is not proven by a lockfile carrying another integrity', () => {
	const { candidates, lock, installed } = provenInstall()
	lock.packages['node_modules/svelte-realtime'].integrity = `sha512-${'9'.repeat(86)}==`
	const problems = installProblems(candidates, lock, installed)
	assert.equal(problems.length, 1)
	assert.match(problems[0], /node_modules\/svelte-realtime with integrity sha512-9+==, the candidate is sha512-2+==/)

	delete lock.packages['node_modules/svelte-realtime'].integrity
	assert.match(installProblems(candidates, lock, installed)[0], /integrity unrecorded/)
})

test('an install is not proven when node_modules or the lockfile holds another version', () => {
	const { candidates, lock, installed } = provenInstall()
	installed['svelte-adapter-uws'] = '0.6.0-next.97'
	assert.deepEqual(installProblems(candidates, lock, installed), [
		'node_modules/svelte-adapter-uws/package.json is at 0.6.0-next.97, the candidate is 0.6.0-next.98'
	])
	installed['svelte-adapter-uws'] = null
	assert.match(installProblems(candidates, lock, installed)[0], /not installed/)

	const second = provenInstall()
	second.lock.packages['node_modules/svelte-adapter-uws-extensions'].version = '0.6.0-next.65'
	assert.deepEqual(installProblems(second.candidates, second.lock, second.installed), [
		'package-lock.json has node_modules/svelte-adapter-uws-extensions at 0.6.0-next.65, the candidate is 0.6.0-next.98'
	])
})

test('an install is not proven when a candidate is absent from the lockfile or present twice', () => {
	const { candidates, lock, installed } = provenInstall()
	delete lock.packages['node_modules/svelte-realtime']
	assert.deepEqual(installProblems(candidates, lock, installed), ['package-lock.json has no entry for node_modules/svelte-realtime'])
	assert.equal(installProblems(candidates, {}, installed).length, 3)

	const nested = provenInstall()
	nested.lock.packages['node_modules/svelte-realtime/node_modules/svelte-adapter-uws'] = { version: '0.6.0-next.97', integrity: 'sha512-old' }
	// A package whose name only ends in a candidate's name is not a second copy of it.
	nested.lock.packages['node_modules/not-svelte-realtime'] = { version: '1.0.0', integrity: 'sha512-y' }
	nested.lock.packages['node_modules/@scope/svelte-realtime'] = { version: '1.0.0', integrity: 'sha512-z' }
	assert.deepEqual(installProblems(nested.candidates, nested.lock, nested.installed), [
		'a second copy of svelte-adapter-uws is installed at node_modules/svelte-realtime/node_modules/svelte-adapter-uws'
	])
})

// ---------------------------------------------------------------------------
// scenarios
// ---------------------------------------------------------------------------

test('the scenario table lists the scenarios in the order they run', () => {
	assert.deepEqual(SCENARIOS.map((scenario) => scenario.name), [
		'unit', 'integration', 'crud', 'presence', 'cursors', 'clustered-smooth', 'e2e-main', 'e2e-cluster'
	])
	assert.deepEqual(SCENARIOS.filter((scenario) => scenario.runner === 'npm').map((scenario) => scenario.script), ['test:unit', 'test:integration'])
	const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts
	for (const scenario of SCENARIOS) {
		if (scenario.runner === 'npm') assert.ok(scripts[scenario.script], `package.json must define ${scenario.script}`)
		else assert.ok(['main', 'cluster'].includes(scenario.tier), `${scenario.name} must name its tier`)
	}
	assert.deepEqual(SCENARIOS.filter((scenario) => scenario.runner === 'e2e' && !scenario.specs).map((scenario) => [scenario.name, scenario.tier]), [
		['e2e-main', 'main'], ['e2e-cluster', 'cluster']
	])
})

test('every spec file a scenario lists exists and is selected by nothing else', () => {
	// What is checked: each listed path is a file under test/e2e/; read as the
	// pattern Playwright makes of a file argument (a regular expression tried
	// against the file's path), it matches that one file of the directory and
	// no other; a scenario lists no file twice; and the file belongs to the
	// scenario's tier by the naming rule playwright.config.js applies, which is
	// that the cluster project takes *.cluster.spec.js and the main project
	// leaves those and _*.spec.js out. Not looked at: the main project's other
	// exclusions, which are single named files.
	const onDisk = readdirSync(join(root, 'test/e2e')).map((name) => `test/e2e/${name}`)
	const focused = SCENARIOS.filter((scenario) => scenario.specs)
	assert.deepEqual(focused.map((scenario) => scenario.name), ['crud', 'presence', 'cursors', 'clustered-smooth'])
	for (const scenario of focused) {
		assert.ok(scenario.specs.length > 0, `${scenario.name} must list spec files`)
		assert.equal(new Set(scenario.specs).size, scenario.specs.length, `${scenario.name} lists a file twice`)
		for (const spec of scenario.specs) {
			assert.ok(existsSync(join(root, spec)), `${scenario.name}: ${spec} does not exist`)
			assert.deepEqual(onDisk.filter((path) => new RegExp(spec, 'i').test(path)), [spec], `${scenario.name}: ${spec} must select itself only`)
			const name = spec.slice('test/e2e/'.length)
			assert.equal(name.endsWith('.cluster.spec.js'), scenario.tier === 'cluster', `${scenario.name}: ${spec} is not a ${scenario.tier} spec`)
			assert.ok(name.endsWith('.spec.js') && !name.startsWith('_'), `${scenario.name}: ${spec} is not a spec the ${scenario.tier} project runs`)
		}
	}
})

test('with no scenario named, all run, and a focused set is read from its whole tier', () => {
	assert.deepEqual(selectScenarios().map(({ name, derivedFrom }) => [name, derivedFrom]), [
		['unit', undefined],
		['integration', undefined],
		['crud', 'e2e-main'],
		['presence', 'e2e-main'],
		['cursors', 'e2e-main'],
		['clustered-smooth', 'e2e-cluster'],
		['e2e-main', undefined],
		['e2e-cluster', undefined]
	])
	assert.deepEqual(selectScenarios([]), selectScenarios())
})

test('named scenarios run in table order, each once, with a run of their own unless their tier is selected too', () => {
	const picked = selectScenarios(['clustered-smooth', 'unit', 'crud', 'unit'])
	assert.deepEqual(picked.map((scenario) => scenario.name), ['unit', 'crud', 'clustered-smooth'])
	assert.ok(picked.every((scenario) => !('derivedFrom' in scenario)))
	assert.deepEqual(picked[1], SCENARIOS.find((scenario) => scenario.name === 'crud'))

	// The whole cluster tier does not make a main-tier set a derived one.
	assert.deepEqual(selectScenarios(['crud', 'e2e-cluster', 'clustered-smooth']).map(({ name, derivedFrom }) => [name, derivedFrom]), [
		['crud', undefined], ['clustered-smooth', 'e2e-cluster'], ['e2e-cluster', undefined]
	])
})

test('a scenario that does not exist is refused by name', () => {
	assert.throws(() => selectScenarios(['unit', 'e2e']), (error) => error instanceof InputError && /^--scenario e2e: no such scenario\. Choose from unit, integration, /.test(error.message))
})

// ---------------------------------------------------------------------------
// command line
// ---------------------------------------------------------------------------

test('the command line is one candidates file plus the listed options', () => {
	assert.deepEqual(parseArguments(['candidates.json']), { candidates: 'candidates.json', scenarios: [], report: null, keep: false })
	assert.deepEqual(parseArguments(['--scenario', 'unit', 'dir with space/candidates.json', '--keep', '--scenario=crud', '--report', 'out/report.json']), {
		candidates: 'dir with space/candidates.json', scenarios: ['unit', 'crud'], report: 'out/report.json', keep: true
	})
	assert.deepEqual(parseArguments(['c.json', '--report=a=b.json']).report, 'a=b.json')
})

test('a command line the command does not understand is refused', () => {
	const refusesArguments = (argv, pattern) => assert.throws(() => parseArguments(argv), (error) => error instanceof InputError && pattern.test(error.message))
	refusesArguments([], /no candidates file given/)
	refusesArguments(['--keep'], /no candidates file given/)
	refusesArguments(['a.json', 'b.json'], /unexpected argument b\.json/)
	refusesArguments(['a.json', '--scenario'], /--scenario needs a value/)
	refusesArguments(['a.json', '--report='], /--report needs a value/)
	refusesArguments(['a.json', '--verbose'], /unknown option --verbose/)
	refusesArguments(['a.json', '--keep=yes'], /unknown option --keep=yes/)
	refusesArguments(['a.json', '-k'], /unknown option -k/)
})

// ---------------------------------------------------------------------------
// Playwright reports
// ---------------------------------------------------------------------------

const RED = '\u001b[31m'
const RESET = '\u001b[39m'

function attempt(status, message) {
	return { status, duration: 100, ...(message ? { error: { message }, errors: [{ message }] } : {}) }
}

/**
 * `status` is the outcome Playwright reports. `expectedStatus` is `skipped`
 * only for a test that skipped itself, which is how the report tells such a
 * test from one that was passed over.
 */
function spec(title, file, line, status, attempts, expectedStatus = 'passed') {
	return { title, file, line, tests: [{ projectName: 'main', status, expectedStatus, results: attempts }] }
}

/**
 * A report in the JSON reporter's layout, written as on Windows: the config
 * path with backslashes, the test directory with forward slashes.
 */
function playwrightReport() {
	return {
		config: { configFile: 'C:\\work\\demo copy\\playwright.config.js', rootDir: 'C:/work/demo copy/test/e2e' },
		errors: [],
		suites: [
			{
				title: 'board.spec.js',
				file: 'board.spec.js',
				specs: [spec('creates a board', 'board.spec.js', 10, 'expected', [attempt('passed')])],
				suites: [{
					title: '/board/[slug]',
					file: 'board.spec.js',
					specs: [
						spec('renders', 'board.spec.js', 28, 'expected', [attempt('passed')]),
						spec('syncs two tabs', 'board.spec.js', 196, 'unexpected', [
							attempt('failed', `Error: ${RED}expect(${RESET}locator).toHaveCount(expected) failed\n\nExpected: 1\nReceived: 0`)
						]),
						spec('settles after a retry', 'board.spec.js', 240, 'flaky', [attempt('failed', 'Error: first try'), attempt('passed')]),
						spec('is skipped by its own code', 'board.spec.js', 252, 'skipped', [attempt('skipped')], 'skipped')
					]
				}]
			},
			{
				title: 'control-ordering.spec.js',
				file: 'control-ordering.spec.js',
				specs: [
					spec('ordering holds', 'control-ordering-helpers.js', 40, 'expected', [attempt('passed')]),
					spec('ordering survives a reconnect', 'control-ordering-helpers.js', 77, 'unexpected', [attempt('timedOut', `${RED}Test timeout of 30000ms exceeded.${RESET}`)])
				]
			},
			{
				title: 'undo-redo.spec.js',
				file: 'undo-redo.spec.js',
				specs: [spec('restores a note', 'undo-redo.spec.js', 39, 'expected', [attempt('passed')])]
			}
		]
	}
}

const tier = { name: 'e2e-main', runner: /** @type {const} */ ('e2e'), tier: /** @type {const} */ ('main') }
const focus = (specs, derivedFrom) => ({
	name: 'crud', runner: /** @type {const} */ ('e2e'), tier: /** @type {const} */ ('main'), specs, ...(derivedFrom ? { derivedFrom } : {})
})
const BOARD = 'test/e2e/board.spec.js'
const ORDERING = 'test/e2e/control-ordering.spec.js'
const UNDO = 'test/e2e/undo-redo.spec.js'

test('a Playwright report is read per test, by the spec file each test was collected from', () => {
	const { tests, errors } = readPlaywrightReport(playwrightReport())
	assert.deepEqual(errors, [])
	assert.deepEqual(tests.map(({ file, title, state }) => [file, title, state]), [
		[BOARD, 'creates a board', 'passed'],
		[BOARD, '/board/[slug] > renders', 'passed'],
		[BOARD, '/board/[slug] > syncs two tabs', 'failed'],
		[BOARD, '/board/[slug] > settles after a retry', 'flaky'],
		[BOARD, '/board/[slug] > is skipped by its own code', 'skipped'],
		// Declared in a helper, collected from the spec file: the spec file is the test's file.
		[ORDERING, 'ordering holds', 'passed'],
		[ORDERING, 'ordering survives a reconnect', 'failed'],
		[UNDO, 'restores a note', 'passed']
	])
	// A line is given only where it is a line of the spec file itself.
	assert.equal(tests[2].line, 196)
	assert.equal('line' in tests[6], false)
	// Terminal colour codes are dropped and only the first line is kept.
	assert.equal(tests[2].firstLine, 'Error: expect(locator).toHaveCount(expected) failed')
	assert.equal(tests[6].firstLine, 'Test timeout of 30000ms exceeded.')
	assert.equal(tests[3].durationMs, 200)
})

test('a whole-tier scenario counts every test and fails on a failed one', () => {
	const run = readHarnessRun({ exitCode: 1, durationMs: 60_000, report: playwrightReport() })
	assert.equal(run.problem, null)
	assert.deepEqual(scenarioFromHarnessRun(tier, run), {
		name: 'e2e-main',
		status: 'failed',
		durationMs: 60_000,
		passed: 4,
		failed: 2,
		skipped: 1,
		failedTitles: [
			'test/e2e/board.spec.js > /board/[slug] > syncs two tabs',
			'test/e2e/control-ordering.spec.js > ordering survives a reconnect'
		],
		tests: { passed: 4, failed: 2, flaky: 1, skipped: 1 },
		failures: [
			{ file: BOARD, line: 196, title: '/board/[slug] > syncs two tabs', firstLine: 'Error: expect(locator).toHaveCount(expected) failed' },
			{ file: ORDERING, title: 'ordering survives a reconnect', firstLine: 'Test timeout of 30000ms exceeded.' }
		]
	})
})

test('a flaky test is counted as flaky and does not fail its scenario', () => {
	const report = playwrightReport()
	report.suites[0].suites[0].specs.splice(1, 1) // drop the failed test, keep the flaky one
	const result = scenarioFromHarnessRun(focus([BOARD]), readHarnessRun({ exitCode: 0, durationMs: 9000, report }))
	assert.equal(result.status, 'passed')
	assert.deepEqual(result.tests, { passed: 2, failed: 0, flaky: 1, skipped: 1 })
	assert.deepEqual(result.failedTitles, [])
	assert.equal('detail' in result, false)
})

test('a focused scenario read from its tier counts its own files only', () => {
	const run = readHarnessRun({ exitCode: 1, durationMs: 60_000, report: playwrightReport() })
	const passing = scenarioFromHarnessRun({ ...focus([UNDO], 'e2e-main'), name: 'undo' }, run)
	// The tier failed elsewhere; this set did not.
	assert.equal(passing.status, 'passed')
	assert.equal(passing.derivedFrom, 'e2e-main')
	assert.deepEqual(passing.tests, { passed: 1, failed: 0, flaky: 0, skipped: 0 })
	// Read from another run, so the time is that of its own tests' attempts.
	assert.equal(passing.durationMs, 100)

	const failing = scenarioFromHarnessRun(focus([BOARD, UNDO], 'e2e-main'), run)
	assert.equal(failing.status, 'failed')
	assert.deepEqual(failing.tests, { passed: 3, failed: 1, flaky: 1, skipped: 1 })
	assert.deepEqual(failing.failedTitles, ['test/e2e/board.spec.js > /board/[slug] > syncs two tabs'])
	assert.equal(failing.durationMs, 700)
})

test('a run of its own reports its wall time and no derivedFrom', () => {
	const report = playwrightReport()
	report.suites.splice(0, 2)
	const result = scenarioFromHarnessRun(focus([UNDO]), readHarnessRun({ exitCode: 0, durationMs: 45_000, report }))
	assert.equal(result.status, 'passed')
	assert.equal(result.durationMs, 45_000)
	assert.equal('derivedFrom' in result, false)
})

test('zero executed tests is an error, never a pass', () => {
	// A filter that matched nothing: Playwright writes a report with no suites
	// and an error of its own, and exits non-zero.
	const none = { config: playwrightReport().config, suites: [], errors: [{ message: 'Error: No tests found.\nMake sure that arguments are regular expressions matching test files.' }] }
	const empty = scenarioFromHarnessRun(tier, readHarnessRun({ exitCode: 1, durationMs: 5000, report: none }))
	assert.equal(empty.status, 'error')
	assert.match(empty.detail, /error outside a test: Error: No tests found\./)
	assert.match(empty.detail, /no test was executed/)
	assert.deepEqual(empty.tests, { passed: 0, failed: 0, flaky: 0, skipped: 0 })

	// The same with a clean exit and no error to explain it.
	const silent = scenarioFromHarnessRun(tier, readHarnessRun({ exitCode: 0, durationMs: 5000, report: { ...none, errors: [] } }))
	assert.equal(silent.status, 'error')
	assert.equal(silent.detail, 'no test was executed')

	// Every test skipped by its own code: nothing was executed either.
	const skipped = playwrightReport()
	skipped.suites = [{ title: 'undo-redo.spec.js', file: 'undo-redo.spec.js', specs: [spec('restores a note', 'undo-redo.spec.js', 39, 'skipped', [attempt('skipped')], 'skipped')] }]
	const allSkipped = scenarioFromHarnessRun(focus([UNDO]), readHarnessRun({ exitCode: 0, durationMs: 5000, report: skipped }))
	assert.equal(allSkipped.status, 'error')
	assert.equal(allSkipped.detail, 'no test was executed')
	assert.equal(allSkipped.skipped, 1)
})

test('a listed spec file with no reported test is an error naming the file', () => {
	const report = playwrightReport()
	report.suites.splice(1, 1) // control-ordering produced nothing
	report.suites[0].suites[0].specs.splice(1, 1) // and nothing failed
	const run = readHarnessRun({ exitCode: 0, durationMs: 9000, report })
	const result = scenarioFromHarnessRun(focus([BOARD, ORDERING, UNDO], 'e2e-main'), run)
	assert.equal(result.status, 'error')
	assert.equal(result.detail, 'no test was reported from test/e2e/control-ordering.spec.js')
	assert.equal(result.passed, 3)
})

test('tests the run never reached make the scenario an error, and a failure still reads as failed', () => {
	const report = playwrightReport()
	// Each of these is reported as skipped. Never started, as after a run
	// that stopped early:
	report.suites[2].specs[0] = spec('restores a note', 'undo-redo.spec.js', 39, 'skipped', [])
	// interrupted in its only attempt:
	report.suites[2].specs.push(spec('redoes', 'undo-redo.spec.js', 60, 'skipped', [attempt('interrupted')]))
	// and passed over after a failure earlier in its serial group, which has
	// a skipped attempt but did not expect to be skipped:
	report.suites[2].specs.push(spec('survives reload', 'undo-redo.spec.js', 63, 'skipped', [attempt('skipped')]))
	// A test that would have skipped itself, in a run that stopped before it:
	report.suites[2].specs.push(spec('is for another platform', 'undo-redo.spec.js', 70, 'skipped', [], 'skipped'))
	const run = readHarnessRun({ exitCode: 1, durationMs: 9000, report })
	assert.deepEqual(readPlaywrightReport(report).tests.slice(-4).map((test) => test.state), ['not-run', 'not-run', 'not-run', 'not-run'])

	const unreached = scenarioFromHarnessRun(focus([UNDO], 'e2e-main'), run)
	assert.equal(unreached.status, 'error')
	assert.match(unreached.detail, /^4 tests did not run; no test was executed$/)
	assert.equal(unreached.skipped, 4)

	const whole = scenarioFromHarnessRun(tier, run)
	assert.equal(whole.status, 'failed')
	assert.equal(whole.detail, '4 tests did not run')
	// The test that did skip itself is not one of them.
	assert.deepEqual(whole.tests, { passed: 3, failed: 2, flaky: 1, skipped: 5 })
})

test('an error Playwright raises outside a test makes the scenario an error', () => {
	const report = playwrightReport()
	report.suites[0].suites[0].specs.splice(1, 1)
	report.suites[1].specs.splice(1, 1)
	report.errors = [{ message: `${RED}Error: teardown failed${RESET}\n    at somewhere`, location: { file: 'C:\\work\\demo copy\\test\\e2e\\undo-redo.spec.js', line: 3, column: 1 } }]
	const run = readHarnessRun({ exitCode: 1, durationMs: 9000, report })
	assert.equal(run.problem, null)

	const whole = scenarioFromHarnessRun(tier, run)
	assert.equal(whole.status, 'error')
	assert.equal(whole.detail, 'error outside a test in test/e2e/undo-redo.spec.js: Error: teardown failed')
	// A focused set is charged with it only when it is in one of its files.
	assert.equal(scenarioFromHarnessRun(focus([UNDO], 'e2e-main'), run).status, 'error')
	assert.equal(scenarioFromHarnessRun(focus([BOARD], 'e2e-main'), run).status, 'passed')
})

test('a run that left no report is an error for every scenario read from it', () => {
	const run = readHarnessRun({ exitCode: 1, durationMs: 30_000, report: null })
	assert.equal(run.problem, 'the harness exited 1 and left no Playwright report')
	for (const scenario of [tier, focus([BOARD]), focus([BOARD], 'e2e-main')]) {
		const result = scenarioFromHarnessRun(scenario, run)
		assert.equal(result.status, 'error')
		assert.equal(result.detail, run.problem)
		assert.deepEqual(result.tests, { passed: 0, failed: 0, flaky: 0, skipped: 0 })
	}
	const unreadable = readHarnessRun({ exitCode: 0, durationMs: 1, report: null, reportProblem: 'the Playwright report could not be read' })
	assert.equal(scenarioFromHarnessRun(tier, unreadable).detail, 'the Playwright report could not be read')
})

test('a non-zero exit the report does not explain is an error, not a pass', () => {
	const report = playwrightReport()
	report.suites[0].suites[0].specs.splice(1, 1)
	report.suites[1].specs.splice(1, 1)
	// Every reported test passed, and the harness still exited 1.
	const run = readHarnessRun({ exitCode: 1, durationMs: 9000, report })
	assert.match(run.problem, /exited 1 although the Playwright report holds no failed test and no error/)
	assert.equal(scenarioFromHarnessRun(tier, run).status, 'error')
	assert.equal(scenarioFromHarnessRun(focus([UNDO], 'e2e-main'), run).status, 'error')
	// The same report with a clean exit is a pass.
	assert.equal(scenarioFromHarnessRun(tier, readHarnessRun({ exitCode: 0, durationMs: 9000, report })).status, 'passed')
})

// ---------------------------------------------------------------------------
// node --test reports
// ---------------------------------------------------------------------------

/** What node --test writes through its tap reporter, with one failure of each kind. */
const TAP = String.raw`TAP version 13
# Subtest: passes
ok 1 - passes
  ---
  duration_ms: 0.4893
  type: 'test'
  ...
# Subtest: fails with a message
not ok 2 - fails with a message
  ---
  duration_ms: 1.4007
  type: 'test'
  location: 'C:\\work\\demo copy\\test\\unit\\a.test.js:4:1'
  failureType: 'testCodeFailure'
  error: |-
    one is not two

    1 !== 2
    not ok 9 - a line of the error text, which is no result
    # Subtest: nor does this name a test
    # tests 1234

  code: 'ERR_ASSERTION'
  stack: |-
    TestContext.<anonymous> (file:///C:/work/demo%20copy/test/unit/a.test.js:4:45)
  ...
# Subtest: skipped one
ok 3 - skipped one # SKIP
  ---
  duration_ms: 0.107
  type: 'test'
  ...
# Subtest: owed
not ok 4 - owed # TODO
  ---
  duration_ms: 0.0791
  type: 'test'
  location: 'C:\\work\\demo copy\\test\\unit\\a.test.js:6:1'
  failureType: 'testCodeFailure'
  error: 'not yet'
  ...
# Subtest: a suite
    # Subtest: inner fail: has "quotes" and \# hash
    not ok 1 - inner fail: has "quotes" and \# hash
      ---
      duration_ms: 0.0515
      type: 'test'
      location: 'C:\\work\\demo copy\\test\\unit\\a.test.js:9:2'
      failureType: 'testCodeFailure'
      error: |-
        boom
        second line
      code: 'ERR_TEST_FAILURE'
      ...
    1..1
not ok 5 - a suite
  ---
  duration_ms: 0.2673
  type: 'suite'
  location: 'C:\\work\\demo copy\\test\\unit\\a.test.js:7:1'
  failureType: 'subtestsFailed'
  error: '1 subtest failed'
  code: 'ERR_TEST_FAILURE'
  ...
# pass 77
# fail 0
# two lines a test printed, which are not the totals
# Subtest: outside
not ok 6 - outside
  ---
  duration_ms: 0.3
  type: 'test'
  location: '/somewhere/else/b.test.js:2:1'
  failureType: 'testCodeFailure'
  error: 'it\'s elsewhere'
  code: 'ERR_TEST_FAILURE'
  ...
1..6
# tests 6
# suites 1
# pass 1
# fail 3
# cancelled 0
# skipped 1
# todo 1
# duration_ms 70.325
`

test('a node --test report gives the runner\'s totals and each failed test', () => {
	const { tests, failures, complete } = readTap(TAP, 'c:\\work\\demo copy')
	assert.equal(complete, true)
	// The last totals win over a line a test printed earlier.
	assert.deepEqual(tests, { passed: 1, failed: 3, flaky: 0, skipped: 2 })
	// Three failures: the lines inside the first one's error text are not results.
	assert.deepEqual(failures, [
		{ file: 'test/unit/a.test.js', line: 4, title: 'fails with a message', firstLine: 'one is not two' },
		// Inside a suite: titled with the suite, while the suite is no failure of its own.
		{ file: 'test/unit/a.test.js', line: 9, title: 'a suite > inner fail: has "quotes" and # hash', firstLine: 'boom' },
		// Outside the root the path stays as it is.
		{ file: '/somewhere/else/b.test.js', line: 2, title: 'outside', firstLine: 'it\'s elsewhere' }
	])
})

test('a node --test scenario fails on a failed test and passes without one', () => {
	const unit = SCENARIOS.find((scenario) => scenario.name === 'unit')
	const failed = scenarioFromNodeTests(unit, { exitCode: 1, durationMs: 4000, tap: TAP, root: 'C:\\work\\demo copy' })
	assert.equal(failed.status, 'failed')
	assert.deepEqual([failed.passed, failed.failed, failed.skipped], [1, 3, 2])
	assert.deepEqual(failed.failedTitles, [
		'test/unit/a.test.js > fails with a message',
		'test/unit/a.test.js > a suite > inner fail: has "quotes" and # hash',
		'/somewhere/else/b.test.js > outside'
	])
	assert.equal(failed.durationMs, 4000)

	const green = 'TAP version 13\n# Subtest: fine\nok 1 - fine\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'
	const passed = scenarioFromNodeTests(unit, { exitCode: 0, durationMs: 10, tap: green })
	assert.equal(passed.status, 'passed')
	assert.deepEqual(passed.tests, { passed: 1, failed: 0, flaky: 0, skipped: 0 })
	assert.equal('detail' in passed, false)

	// A cancelled test did not pass.
	const cancelled = scenarioFromNodeTests(unit, { exitCode: 1, durationMs: 10, tap: green.replace('# cancelled 0', '# cancelled 2') })
	assert.equal(cancelled.status, 'failed')
	assert.equal(cancelled.failed, 2)
})

test('a node --test scenario without usable results is an error', () => {
	const unit = SCENARIOS.find((scenario) => scenario.name === 'unit')
	const green = 'TAP version 13\n# Subtest: fine\nok 1 - fine\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'

	const crashed = scenarioFromNodeTests(unit, { exitCode: 1, durationMs: 10, tap: null })
	assert.equal(crashed.status, 'error')
	assert.equal(crashed.detail, 'npm run test:unit exited 1 before the test runner wrote a report')

	const none = scenarioFromNodeTests(unit, { exitCode: 0, durationMs: 10, tap: 'TAP version 13\n1..0\n# tests 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n' })
	assert.equal(none.status, 'error')
	assert.equal(none.detail, 'no test was executed')

	// Cut short: tests were reported, the totals never came.
	const cut = scenarioFromNodeTests(unit, { exitCode: 0, durationMs: 10, tap: 'TAP version 13\n# Subtest: fine\nok 1 - fine\n' })
	assert.equal(cut.status, 'error')
	assert.match(cut.detail, /^the test report has no totals, so the run did not finish/)

	const unexplained = scenarioFromNodeTests(unit, { exitCode: 1, durationMs: 10, tap: green })
	assert.equal(unexplained.status, 'error')
	assert.equal(unexplained.detail, 'npm run test:unit exited 1 although no test failed')
})

test('the reporter options survive a path with spaces, backslashes and quotes', () => {
	assert.equal(
		withTapReport(undefined, 'C:\\Temp dir\\qualify "x"\\unit.tap'),
		'--test-reporter=spec --test-reporter-destination=stdout --test-reporter=tap --test-reporter-destination="C:\\\\Temp dir\\\\qualify \\"x\\"\\\\unit.tap"'
	)
	assert.match(withTapReport('--max-old-space-size=4096', '/tmp/unit.tap'), /^--max-old-space-size=4096 --test-reporter=spec /)
	assert.doesNotMatch(withTapReport('', '/tmp/unit.tap'), /^ /)
})

test('this node writes a report through those options that reads back as what ran', { timeout: 60_000 }, () => {
	// What is checked: a `node --test` child given only these NODE_OPTIONS,
	// with its report sent to a path holding a space, writes a file there that
	// readTap reads as 1 passed, 2 failed and 1 skipped with both failures
	// located and titled; and a node child that runs no tests leaves no file.
	const dir = mkdtempSync(join(tmpdir(), 'srd qualify tap-'))
	try {
		const file = join(dir, 'sample.test.js')
		writeFileSync(file, [
			'import test from \'node:test\'',
			'import assert from \'node:assert/strict\'',
			'test(\'holds\', () => {})',
			'test(\'breaks\', () => { assert.equal(1, 2, \'one is not two\') })',
			'test(\'waits\', { skip: true }, () => {})',
			'test(\'outer\', async (t) => { await t.test(\'inner\', () => { throw new Error(\'inner boom\') }) })',
			''
		].join('\n'))
		const tap = join(dir, 'report.tap')
		// NODE_OPTIONS is replaced, not extended: when this suite itself runs
		// under these options, the child would otherwise write its report over
		// the one being written for this suite. NODE_TEST_CONTEXT is what makes
		// a node process report to a parent runner instead of to its reporters.
		/** @type {NodeJS.ProcessEnv} */
		const env = { ...process.env, NODE_OPTIONS: withTapReport(undefined, tap) }
		delete env.NODE_TEST_CONTEXT
		const idle = spawnSync(process.execPath, ['-e', '0'], { env, encoding: 'utf8', timeout: 30_000 })
		assert.equal(idle.status, 0, idle.stderr)
		assert.equal(existsSync(tap), false, 'a process that runs no tests must not create the report')

		const run = spawnSync(process.execPath, ['--test', file], { env, encoding: 'utf8', timeout: 30_000 })
		assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`)
		const { tests, failures, complete } = readTap(readFileSync(tap, 'utf8'), dir)
		assert.equal(complete, true)
		// `outer` fails with the test inside it, and the runner counts both.
		assert.deepEqual(tests, { passed: 1, failed: 3, flaky: 0, skipped: 1 })
		assert.deepEqual(failures.map(({ file: where, title, firstLine }) => [where, title, firstLine]), [
			['sample.test.js', 'breaks', 'one is not two'],
			['sample.test.js', 'outer > inner', 'inner boom'],
			['sample.test.js', 'outer', '1 subtest failed']
		])
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

function reportOf(statuses) {
	const unit = SCENARIOS.find((scenario) => scenario.name === 'unit')
	const green = 'TAP version 13\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'
	const scenarios = statuses.map((status) => {
		if (status === 'passed') return scenarioFromNodeTests(unit, { exitCode: 0, durationMs: 1, tap: green })
		if (status === 'failed') return scenarioFromNodeTests(unit, { exitCode: 1, durationMs: 1, tap: green.replace('# fail 0', '# fail 1') })
		return scenarioError(unit, 'not run: npm ci failed with exit 1')
	})
	return buildReport({
		startedAt: new Date('2026-11-30T10:00:00.000Z'),
		finishedAt: new Date('2026-11-30T10:42:00.000Z'),
		demo: { commit: 'c'.repeat(40), dirty: false },
		environment: { node: 'v24.13.1', platform: 'win32', arch: 'x64', kit: '2.70.2', svelte: '5.55.7', vite: '7.3.7' },
		candidates: PACKAGE_NAMES.map((name) => ({ ...entry(name), ignored: true })),
		scenarios
	})
}

test('the report is ok only when every selected scenario passed', () => {
	assert.equal(reportOf(['passed', 'passed', 'passed']).ok, true)
	assert.equal(reportOf(['passed']).ok, true)
	assert.equal(reportOf(['passed', 'failed', 'passed']).ok, false)
	assert.equal(reportOf(['passed', 'passed', 'error']).ok, false)
	assert.equal(reportOf(['error']).ok, false)
	// Nothing ran, so nothing was qualified.
	assert.equal(reportOf([]).ok, false)
})

test('the report carries what it ran against and the flat fields of each scenario', () => {
	const report = reportOf(['passed', 'error'])
	assert.deepEqual(Object.keys(report), [
		'schemaVersion', 'startedAt', 'finishedAt', 'ok', 'platform', 'node', 'demo', 'environment', 'candidates', 'scenarios'
	])
	assert.equal(report.schemaVersion, 1)
	assert.equal(report.startedAt, '2026-11-30T10:00:00.000Z')
	assert.equal(report.finishedAt, '2026-11-30T10:42:00.000Z')
	assert.equal(report.platform, 'win32-x64')
	assert.equal(report.node, 'v24.13.1')
	assert.deepEqual(report.demo, { commit: 'c'.repeat(40), dirty: false })
	assert.deepEqual(report.environment, { node: 'v24.13.1', platform: 'win32', arch: 'x64', kit: '2.70.2', svelte: '5.55.7', vite: '7.3.7' })
	assert.deepEqual(report.candidates, PACKAGE_NAMES.map((name) => {
		const { version, commit, integrity, shasum, tarball } = entry(name)
		return { name, version, commit, integrity, shasum, tarball }
	}))
	assert.deepEqual(report.scenarios[0], {
		name: 'unit', status: 'passed', durationMs: 1, passed: 1, failed: 0, skipped: 0, failedTitles: [],
		tests: { passed: 1, failed: 0, flaky: 0, skipped: 0 }, failures: []
	})
	assert.deepEqual(report.scenarios[1], {
		name: 'unit', status: 'error', durationMs: 0, passed: 0, failed: 0, skipped: 0, failedTitles: [],
		tests: { passed: 0, failed: 0, flaky: 0, skipped: 0 }, failures: [], detail: 'not run: npm ci failed with exit 1'
	})
	// A scenario that was to be read from another says so even when it never ran.
	assert.equal(scenarioError({ name: 'crud', runner: 'e2e', tier: 'main', specs: [BOARD], derivedFrom: 'e2e-main' }, 'not run').derivedFrom, 'e2e-main')
})

// ---------------------------------------------------------------------------
// the disposable copy
// ---------------------------------------------------------------------------

test('a copy is named after the run that made it', () => {
	const name = copyName(64708, 1785482486622)
	assert.equal(name, 'srd-qualify-64708-1785482486622')
	assert.equal(COPY_NAME.exec(name)[1], '64708')
})

test('only an unmarked copy whose run is gone is removed', () => {
	const dead = () => false
	const alive = () => true
	const unmarked = () => false
	const gone = 'srd-qualify-400-1785481676633'
	const running = 'srd-qualify-500-1785482486622'
	const kept = 'srd-qualify-300-1785480000000'
	assert.deepEqual(abandonedCopies([gone], dead, unmarked), [gone])
	// A running qualification keeps the copy it is working in.
	assert.deepEqual(abandonedCopies([running], alive, unmarked), [])
	assert.deepEqual(abandonedCopies([gone, running, kept], (pid) => pid === 500, (name) => name === kept), [gone])
	// A copy kept on purpose outlives its run.
	assert.deepEqual(abandonedCopies([kept], dead, () => true), [])
})

test('directories that are not copies are never removed', () => {
	const foreign = ['srd-qualify', 'srd-qualify-abc-1', 'srd-qualify-1-2-3', 'srd-qualify-1-2.index', 'x-srd-qualify-1-2', 'srd-build-1-2', 'npm-cache', '']
	assert.deepEqual(abandonedCopies(foreign, () => false, () => false), [])
})

test('the copy is exported by commit id, never by a name that can move', () => {
	const commit = 'a'.repeat(40)
	assert.deepEqual(exportSteps(commit, 'C:\\Temp\\srd-qualify-1-2').map((step) => step.args), [
		['read-tree', commit],
		['checkout-index', '--all', '--prefix=C:/Temp/srd-qualify-1-2/']
	])
	assert.equal(exportSteps('b'.repeat(64), '/tmp/x')[0].args[1], 'b'.repeat(64))
	for (const name of ['HEAD', 'dev', '', 'a'.repeat(39), `${'a'.repeat(40)} `, 'A'.repeat(40), undefined]) {
		assert.throws(() => exportSteps(name, '/tmp/x'), /is not a commit id/)
	}
})

test('a branch that moves after the commit was read does not change what is copied', (t) => {
	const base = mkdtempSync(join(tmpdir(), 'qualify-export-'))
	t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
	const repo = join(base, 'repo')
	const copy = join(base, 'copy')
	mkdirSync(repo)
	mkdirSync(copy)
	const who = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' }
	const git = (args, env = {}) => {
		const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, ...who, ...env } })
		assert.equal(result.status, 0, `git ${args[0]}: ${result.stderr}`)
		return result.stdout.trim()
	}
	// Plumbing only, so the fixture needs no configured identity and runs no hooks.
	const commitMarker = (content, parent) => {
		writeFileSync(join(repo, 'marker.txt'), content)
		git(['add', 'marker.txt'])
		const made = git(['commit-tree', git(['write-tree']), ...(parent ? ['-p', parent] : []), '-m', 'fixture'])
		git(['update-ref', 'HEAD', made])
		return made
	}
	git(['init', '-q'])
	const first = commitMarker('first')
	// The run reads the commit here, for the report.
	const read = git(['rev-parse', 'HEAD'])
	assert.equal(read, first)
	// The branch moves before the copy is made.
	const second = commitMarker('second', first)
	assert.equal(git(['rev-parse', 'HEAD']), second)

	for (const step of exportSteps(read, copy)) git(step.args, { GIT_INDEX_FILE: join(base, 'copy.index') })
	assert.equal(readFileSync(join(copy, 'marker.txt'), 'utf8'), 'first')
})

test('invalid command-line arguments preserve existing reports', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'qualify-arguments-'))
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
	const script = join(root, 'scripts', 'qualify-candidates.mjs')
	const defaultReport = join(dir, 'qualification-report.json')
	const customReport = join(dir, 'custom-report.json')
	const flagNamedReport = join(dir, '--keep')
	const previous = JSON.stringify({ ok: true })
	writeFileSync(defaultReport, previous)
	writeFileSync(customReport, previous)
	writeFileSync(flagNamedReport, previous)

	for (const args of [
		['candidates.json', '--unknown'],
		['candidates.json', '--report', customReport, '--unknown'],
		['candidates.json', '--report', '--keep']
	]) {
		const result = spawnSync(process.execPath, [script, ...args], {
			cwd: dir,
			encoding: 'utf8',
			timeout: 30_000
		})
		assert.equal(result.status, 2, result.stderr)
		assert.match(result.stderr, /Usage:/)
		assert.equal(readFileSync(defaultReport, 'utf8'), previous)
		assert.equal(readFileSync(customReport, 'utf8'), previous)
		assert.equal(readFileSync(flagNamedReport, 'utf8'), previous)
	}
})

test('a refused run removes a previous report at the target path', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'qualify-refusal-'))
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
	const script = join(root, 'scripts', 'qualify-candidates.mjs')

	// Build a valid candidates manifest pointing to real tarballs, then flip one integrity byte.
	const packages = PACKAGE_NAMES.map((name) => {
		const manifest = JSON.stringify({ name, version: '0.6.0-next.98', main: 'index.js' })
		const bytes = gzipSync(Buffer.concat([tarFile('package/package.json', manifest), Buffer.alloc(1024)]))
		const tarball = `${name}-0.6.0-next.98.tgz`
		writeFileSync(join(dir, tarball), bytes)
		return entry(name, { tarball, ...digestsOf(bytes) })
	})
	const tampered = structuredClone(packages)
	tampered[1].integrity = tampered[1].integrity.replace(/.(?===$)/, (c) => (c === 'A' ? 'B' : 'A'))
	const tamperedFile = join(dir, 'tampered.json')
	writeFileSync(tamperedFile, JSON.stringify({ schemaVersion: 1, packages: tampered }))

	const report = join(dir, 'report.json')
	writeFileSync(report, JSON.stringify({ ok: true, candidates: packages }))
	const badIntegrity = spawnSync(process.execPath, [script, tamperedFile, '--scenario', 'unit', '--report', report], {
		encoding: 'utf8',
		timeout: 30_000
	})
	assert.equal(badIntegrity.status, 2, badIntegrity.stderr)
	assert.match(badIntegrity.stderr, /integrity mismatch/)
	assert.equal(existsSync(report), false, 'a tampered-integrity refusal must remove the earlier report')

	// Unknown scenario name also removes a pre-existing report before exiting 2.
	const validFile = join(dir, 'valid.json')
	writeFileSync(validFile, JSON.stringify({ schemaVersion: 1, packages }))
	writeFileSync(report, JSON.stringify({ ok: true }))
	const badScenario = spawnSync(process.execPath, [script, validFile, '--scenario', 'e2e-cluter', '--report', report], {
		encoding: 'utf8',
		timeout: 30_000
	})
	assert.equal(badScenario.status, 2, badScenario.stderr)
	assert.match(badScenario.stderr, /no such scenario/)
	assert.equal(existsSync(report), false, 'an unknown-scenario refusal must remove the earlier report')

	// Passing a directory as --report exits 2 without removing the directory.
	const reportDir = join(dir, 'report-dir')
	mkdirSync(reportDir)
	const dirReport = spawnSync(process.execPath, [script, tamperedFile, '--report', reportDir], {
		encoding: 'utf8',
		timeout: 30_000
	})
	assert.equal(dirReport.status, 2, dirReport.stderr)
	assert.match(dirReport.stderr, /is a directory/)
	assert.equal(existsSync(reportDir), true, 'a directory passed to --report must not be removed')

	// Default qualification-report.json in cwd is also removed on a missing candidates file.
	const defaultReport = join(dir, 'qualification-report.json')
	writeFileSync(defaultReport, JSON.stringify({ ok: true }))
	const missingFile = spawnSync(process.execPath, [script, join(dir, 'does-not-exist.json')], {
		cwd: dir,
		encoding: 'utf8',
		timeout: 30_000
	})
	assert.equal(missingFile.status, 2, missingFile.stderr)
	assert.match(missingFile.stderr, /cannot be read/)
	assert.equal(existsSync(defaultReport), false, 'a missing-candidates refusal must remove the default report')

	// On POSIX, a non-regular special file like /dev/null is refused with exit 2 and never unlinked.
	if (process.platform !== 'win32' && existsSync('/dev/null')) {
		const special = spawnSync(process.execPath, [script, tamperedFile, '--report', '/dev/null'], {
			encoding: 'utf8',
			timeout: 30_000
		})
		assert.equal(special.status, 2, special.stderr)
		assert.match(special.stderr, /not a regular file/)
		assert.equal(existsSync('/dev/null'), true)
	}
})
