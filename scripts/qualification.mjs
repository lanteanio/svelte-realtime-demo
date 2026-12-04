/**
 * Qualifying packed library candidates before they are published: the rules.
 *
 * scripts/qualify-candidates.mjs installs three tarballs into a disposable
 * copy of this app and runs scenarios against them. Everything that decides
 * something lives here, as functions over plain values, so each rule can be
 * tested without installing anything: what a candidates file must hold, what
 * the bytes of a tarball must hash to, which spec files a scenario runs, and
 * how a test runner's own report becomes a scenario result.
 */

import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'

/** The packages qualified together, in the order they are published. */
export const PACKAGE_NAMES = Object.freeze([
	'svelte-adapter-uws',
	'svelte-adapter-uws-extensions',
	'svelte-realtime'
])

/**
 * Something wrong with what the command was given: its arguments, the
 * candidates file, or a tarball that is not what the file says it is. The
 * command reports these and exits before it installs anything.
 */
export class InputError extends Error {}

/**
 * @typedef {{ name: string, version: string, commit: string, tarball: string, integrity: string, shasum: string }} Candidate
 * @typedef {{ passed: number, failed: number, flaky: number, skipped: number }} Counts
 * @typedef {{ file: string, title: string, firstLine: string, line?: number }} Failure
 * @typedef {{ name: string, runner: 'npm' | 'e2e', script?: string, tier?: 'main' | 'cluster', specs?: readonly string[], derivedFrom?: string }} Scenario
 */

/**
 * Read a candidates file. Everything this command knows about the file's
 * format is in this one function: the names of its keys, the shape of each
 * value, and the version of the format it accepts. The rest of the command
 * sees only the Candidate objects returned here, in publish order.
 *
 * Keys this function does not name are ignored, at the top level and inside a
 * package entry, so the file can carry more than this reader uses. A key it
 * does name must be present and well formed, and the three packages must each
 * be listed exactly once; the order they are listed in does not matter.
 *
 * @param {string} text the file's contents
 * @returns {Candidate[]}
 */
export function parseCandidates(text) {
	// The file's own spelling. A key the file renames changes on its line
	// here and nowhere else: the first column is what the rest of this
	// command calls the value, the second is the key it is read from.
	const VERSION = ['schemaVersion', 1]
	const LIST = 'packages'
	const hex40 = /^[0-9a-f]{40}$/
	/** @type {[keyof Candidate, string, RegExp, string][]} */
	const FIELDS = [
		['name', 'name', /^\S+$/, 'a package name'],
		['version', 'version', /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/, 'a semver version'],
		['commit', 'commit', hex40, '40 lowercase hex characters'],
		['tarball', 'tarball', /\S/, 'the path of a .tgz file'],
		// A sha512 digest is 64 bytes, which base64 spells as 86 characters
		// and two of padding.
		['integrity', 'integrity', /^sha512-[A-Za-z0-9+/]{86}==$/, 'sha512- followed by 88 base64 characters'],
		['shasum', 'shasum', hex40, '40 lowercase hex characters']
	]

	let file
	try {
		file = JSON.parse(text)
	} catch (error) {
		throw new InputError(`the candidates file is not valid JSON: ${error.message}`)
	}
	if (!isRecord(file)) throw new InputError('the candidates file must hold a JSON object')
	if (file[VERSION[0]] !== VERSION[1]) {
		throw new InputError(`${VERSION[0]}: expected ${VERSION[1]}, got ${show(file[VERSION[0]])}`)
	}
	if (!Array.isArray(file[LIST])) throw new InputError(`${LIST}: expected an array, got ${show(file[LIST])}`)

	/** @type {Map<string, Candidate>} */
	const listed = new Map()
	file[LIST].forEach((entry, index) => {
		const at = `${LIST}[${index}]`
		if (!isRecord(entry)) throw new InputError(`${at}: expected an object, got ${show(entry)}`)
		const candidate = /** @type {Candidate} */ ({})
		for (const [property, key, pattern, shape] of FIELDS) {
			const value = entry[key]
			if (value === undefined) throw new InputError(`${at}.${key}: missing`)
			if (typeof value !== 'string' || !pattern.test(value)) {
				throw new InputError(`${at}.${key}: expected ${shape}, got ${show(value)}`)
			}
			candidate[property] = value
		}
		const nameKey = FIELDS[0][1]
		if (!PACKAGE_NAMES.includes(candidate.name)) {
			throw new InputError(`${at}.${nameKey}: ${show(candidate.name)} is not one of ${PACKAGE_NAMES.join(', ')}`)
		}
		if (listed.has(candidate.name)) throw new InputError(`${at}.${nameKey}: ${candidate.name} is listed more than once`)
		listed.set(candidate.name, candidate)
	})
	for (const name of PACKAGE_NAMES) {
		if (!listed.has(name)) throw new InputError(`${LIST}: no entry for ${name}`)
	}
	return PACKAGE_NAMES.map((name) => /** @type {Candidate} */ (listed.get(name)))
}

function isRecord(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A value as it would be written in JSON, for an error message. */
function show(value) {
	return value === undefined ? 'nothing' : JSON.stringify(value)
}

/**
 * The two digests npm records for a tarball: the sha512 as a Subresource
 * Integrity string, which is what a lockfile carries, and the sha1 in hex.
 *
 * @param {Uint8Array} bytes the tarball file
 */
export function digestsOf(bytes) {
	return {
		integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
		shasum: createHash('sha1').update(bytes).digest('hex')
	}
}

/**
 * The package.json a packed tarball carries, read out of the tarball's bytes.
 *
 * Read here rather than through a `tar` program for two reasons. The check
 * then runs on the very bytes that were hashed, with no second read of the
 * file in between. And `tar` is not one program: under Git Bash on Windows it
 * is GNU tar, which takes the colon in `C:\...` for a remote host, while cmd
 * and PowerShell find bsdtar.
 *
 * Only what `npm pack` writes is understood: a gzip stream holding ustar
 * headers, with the manifest at package/package.json.
 *
 * @param {Uint8Array} bytes the tarball file
 * @returns {{ name?: unknown, version?: unknown }}
 */
export function tarballManifest(bytes) {
	let tar
	try {
		tar = gunzipSync(bytes)
	} catch (error) {
		throw new InputError(`not a gzip archive (${error.message})`)
	}
	const text = tarEntry(tar, 'package/package.json')
	if (text === null) throw new InputError('holds no package/package.json')
	try {
		return JSON.parse(text)
	} catch {
		throw new InputError('its package/package.json is not valid JSON')
	}
}

/**
 * The contents of one regular file in a tar archive, or null when the archive
 * has no such file. A tar archive is a run of 512-byte blocks: a header block
 * naming a file and giving its size in octal, then the file's bytes padded to
 * a whole block, and two blocks of zeros at the end.
 *
 * @param {Buffer} tar
 * @param {string} wanted
 */
function tarEntry(tar, wanted) {
	const BLOCK = 512
	const field = (header, start, length) => {
		const raw = header.subarray(start, start + length)
		const end = raw.indexOf(0)
		return raw.toString('utf8', 0, end < 0 ? length : end)
	}
	for (let offset = 0; offset + BLOCK <= tar.length;) {
		const header = tar.subarray(offset, offset + BLOCK)
		if (header.every((byte) => byte === 0)) break
		const size = Number.parseInt(field(header, 124, 12).trim(), 8)
		const body = offset + BLOCK
		if (!Number.isInteger(size) || size < 0 || body + size > tar.length) {
			throw new InputError('not a tar archive that npm pack would write')
		}
		// A ustar header splits a long path into a prefix and a name.
		const prefix = field(header, 345, 155)
		const name = prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100)
		// Type '0', or a zero byte in archives older than ustar, is a regular file.
		const regular = header[156] === 0x30 || header[156] === 0
		if (regular && name === wanted) return tar.toString('utf8', body, body + size)
		offset = body + Math.ceil(size / BLOCK) * BLOCK
	}
	return null
}

/**
 * Refuse a tarball that is not the one the candidates file describes: its
 * bytes must hash to the listed integrity and shasum, and the manifest inside
 * must carry the listed name and version.
 *
 * @param {Candidate} candidate
 * @param {Uint8Array} bytes the tarball file
 */
export function checkTarball(candidate, bytes) {
	const actual = digestsOf(bytes)
	for (const key of /** @type {const} */ (['integrity', 'shasum'])) {
		if (actual[key] !== candidate[key]) {
			throw new InputError(
				`${candidate.name}: ${key} mismatch. ${candidate.tarball} is ${actual[key]}, ` +
				`the candidates file says ${candidate[key]}`
			)
		}
	}
	let manifest
	try {
		manifest = tarballManifest(bytes)
	} catch (error) {
		if (error instanceof InputError) throw new InputError(`${candidate.name}: ${candidate.tarball} ${error.message}`)
		throw error
	}
	for (const key of /** @type {const} */ (['name', 'version'])) {
		if (manifest[key] !== candidate[key]) {
			throw new InputError(
				`${candidate.name}: ${key} mismatch. The package.json inside ${candidate.tarball} says ` +
				`${show(manifest[key])}, the candidates file says ${show(candidate[key])}`
			)
		}
	}
}

/**
 * What the copy's lockfile and node_modules must show before a scenario may
 * run: each candidate installed once, at the top level, at the listed version,
 * from bytes with the listed sha512. The lockfile's integrity is npm's own
 * record of what it unpacked, so equality here is what ties a report to the
 * tarballs it names.
 *
 * A second copy of a candidate nested under another package is a problem too:
 * the app would then run two versions of it side by side, which is the state
 * a registry install of the three would never produce.
 *
 * @param {Candidate[]} candidates
 * @param {{ packages?: Record<string, Record<string, any>> }} lock the copy's package-lock.json
 * @param {Record<string, string | null>} installed version in node_modules/<name>/package.json, null when absent
 * @returns {string[]} one line per problem; empty when the install is proven
 */
export function installProblems(candidates, lock, installed) {
	const problems = []
	const packages = lock.packages ?? {}
	for (const { name, version, integrity } of candidates) {
		const top = `node_modules/${name}`
		if (installed[name] !== version) {
			problems.push(`${top}/package.json is at ${installed[name] ?? 'no version (not installed)'}, the candidate is ${version}`)
		}
		const entry = packages[top]
		if (!entry) {
			problems.push(`package-lock.json has no entry for ${top}`)
		} else {
			if (entry.version !== version) problems.push(`package-lock.json has ${top} at ${entry.version}, the candidate is ${version}`)
			if (entry.integrity !== integrity) {
				problems.push(`package-lock.json has ${top} with integrity ${entry.integrity ?? 'unrecorded'}, the candidate is ${integrity}`)
			}
		}
		for (const path of Object.keys(packages)) {
			if (path.endsWith(`/${top}`)) problems.push(`a second copy of ${name} is installed at ${path}`)
		}
	}
	return problems
}

const E2E = 'test/e2e/'

/**
 * The scenarios, in the order they run.
 *
 * `unit` and `integration` are npm scripts. The rest go through the e2e
 * harness (scripts/run-local-e2e.mjs): a scenario with `specs` runs those
 * files of its tier, one without runs the whole tier. Cluster scenarios run
 * on four replicas.
 *
 * @type {readonly Scenario[]}
 */
export const SCENARIOS = Object.freeze([
	{ name: 'unit', runner: 'npm', script: 'test:unit' },
	{ name: 'integration', runner: 'npm', script: 'test:integration' },
	{
		// Creating, editing, moving and deleting boards and notes, the same
		// operations seen from a second visitor, undo and redo, and the two
		// demos that are a list with writes: todos and pagination.
		name: 'crud',
		runner: 'e2e',
		tier: 'main',
		specs: [
			'board.spec.js',
			'board-settings.spec.js',
			'note-operations.spec.js',
			'note-color-selection.spec.js',
			'realtime-sync.spec.js',
			'undo-redo.spec.js',
			'demos-todos-rollback.spec.js',
			'demos-pagination.spec.js'
		].map((file) => E2E + file)
	},
	{
		// Who is here: board presence and its roster against the real Redis,
		// lobby membership, the multiplayer roster, and chat room occupancy.
		name: 'presence',
		runner: 'e2e',
		tier: 'main',
		specs: [
			'board-presence.redis.spec.js',
			'demos-lobbies.spec.js',
			'demos-multiplayer.spec.js',
			'demos-chat.spec.js'
		].map((file) => E2E + file)
	},
	{
		// Board cursors: the overlay and its wire traffic, cursor frames held
		// back until board participation is acknowledged, and a cursor drawn
		// in a second tab.
		name: 'cursors',
		runner: 'e2e',
		tier: 'main',
		specs: [
			'presence-cursors.spec.js',
			'board-participation.spec.js',
			'board.spec.js'
		].map((file) => E2E + file)
	},
	{
		// The demos built on smoothed entity state, each across replicas.
		name: 'clustered-smooth',
		runner: 'e2e',
		tier: 'cluster',
		specs: [
			'demos-shooter.cluster.spec.js',
			'demos-arena.cluster.spec.js',
			'demos-arena-four.cluster.spec.js'
		].map((file) => E2E + file)
	},
	{ name: 'e2e-main', runner: 'e2e', tier: 'main' },
	{ name: 'e2e-cluster', runner: 'e2e', tier: 'cluster' }
])

/**
 * The scenarios a run executes: the named ones, or all of them when none is
 * named, always in table order.
 *
 * A scenario with `specs` whose whole tier is also selected does not get a
 * harness run of its own. Its tier runs once and the scenario's result is
 * read out of that run, which the returned entry records as `derivedFrom`.
 * The whole main tier takes far longer than the three focused sets together,
 * so running both would nearly double a full qualification for no new
 * information: the focused files are a subset of the tier.
 *
 * @param {string[]} [names]
 * @returns {Scenario[]}
 */
export function selectScenarios(names = []) {
	for (const name of names) {
		if (!SCENARIOS.some((scenario) => scenario.name === name)) {
			throw new InputError(`--scenario ${name}: no such scenario. Choose from ${SCENARIOS.map((scenario) => scenario.name).join(', ')}`)
		}
	}
	const selected = SCENARIOS.filter((scenario) => names.length === 0 || names.includes(scenario.name))
	return selected.map((scenario) => {
		const whole = scenario.specs && selected.find((other) => other.tier === scenario.tier && !other.specs)
		return whole ? { ...scenario, derivedFrom: whole.name } : scenario
	})
}

/**
 * Read the command line.
 *
 * @param {string[]} argv the arguments after the script name
 * @returns {{ candidates: string, scenarios: string[], report: string | null, keep: boolean }}
 */
export function parseArguments(argv) {
	const options = { candidates: /** @type {string | null} */ (null), scenarios: [], report: null, keep: false }
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]
		const equals = arg.startsWith('--') ? arg.indexOf('=') : -1
		const flag = equals < 0 ? arg : arg.slice(0, equals)
		if (flag === '--scenario' || flag === '--report') {
			const value = equals < 0 ? argv[++index] : arg.slice(equals + 1)
			if (!value || (equals < 0 && value.startsWith('--'))) throw new InputError(`${flag} needs a value`)
			if (flag === '--report') options.report = value
			else options.scenarios.push(value)
		} else if (arg === '--keep') {
			options.keep = true
		} else if (arg.startsWith('-')) {
			throw new InputError(`unknown option ${arg}`)
		} else if (options.candidates === null) {
			options.candidates = arg
		} else {
			throw new InputError(`unexpected argument ${arg}: one candidates file is expected`)
		}
	}
	if (options.candidates === null) throw new InputError('no candidates file given')
	return { ...options, candidates: options.candidates }
}

/**
 * NODE_OPTIONS that make every `node --test` below a process write a TAP
 * report to `file` while its terminal output stays the spec reporter's.
 *
 * The npm scripts start the test runner themselves and take no reporter
 * argument, so the environment is the only way to reach it. A node process
 * that runs no tests ignores the two options and does not create the file.
 *
 * The path is quoted because NODE_OPTIONS splits on spaces, and inside the
 * quotes a backslash escapes the next character, so each one is doubled.
 *
 * @param {string | undefined} existing NODE_OPTIONS already in the environment
 * @param {string} file where the TAP report goes
 */
export function withTapReport(existing, file) {
	return [
		existing,
		'--test-reporter=spec',
		'--test-reporter-destination=stdout',
		'--test-reporter=tap',
		`--test-reporter-destination="${file.replace(/[\\"]/g, '\\$&')}"`
	].filter(Boolean).join(' ')
}

/**
 * Read the TAP report of a `node --test` run.
 *
 * The counts are the runner's own totals, which it writes as the last lines
 * of the report; a report without them was cut short. Failures are the
 * `not ok` lines of tests, each followed by a block that gives where the test
 * is declared and the error. A suite that failed only because a test inside
 * it did is not a failure of its own, and the runner does not count it as one.
 *
 * @param {string} text
 * @param {string} [root] directory that failure paths are made relative to
 * @returns {{ tests: Counts, failures: Failure[], complete: boolean }}
 */
export function readTap(text, root = '') {
	const lines = text.split(/\r?\n/)
	/** @type {Record<string, number>} */
	const totals = {}
	/** @type {Failure[]} */
	const failures = []
	// Names of the tests enclosing the current line, outermost first. A nested
	// test is indented four spaces per level, under a line naming its parent.
	const enclosing = []
	for (let index = 0; index < lines.length; index++) {
		const body = lines[index].trimStart()
		const indent = lines[index].length - body.length
		const depth = Math.floor(indent / 4)
		// Later lines win: a test that prints such a line itself does so before
		// the runner writes the real totals.
		const total = indent === 0 ? /^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/.exec(body) : null
		if (total) {
			totals[total[1]] = Number(total[2])
			continue
		}
		const started = /^# Subtest: (.*)$/.exec(body)
		if (started) {
			enclosing.length = depth
			enclosing.push(tapText(started[1]))
			continue
		}
		const result = /^(not ok|ok) \d+ - (.*)$/.exec(body)
		if (!result) continue
		// The block under a result line is read here and stepped over, so an
		// error text that itself holds TAP lines is never taken for results.
		const { details, end } = tapDetails(lines, index + 1, indent + 2)
		index = end
		// A failing test marked todo is reported as not ok with a directive
		// after an unescaped #, and the runner counts it as todo.
		if (result[1] === 'ok' || /(?<!\\)# (?:TODO|SKIP)\b/i.test(result[2]) || details.type === 'suite') continue
		const location = /^(.*):(\d+):\d+$/.exec(details.location ?? '')
		failures.push({
			file: location ? relativeTo(root, location[1]) : '',
			...(location ? { line: Number(location[2]) } : {}),
			title: [...enclosing.slice(0, depth), tapText(result[2])].join(' > '),
			firstLine: details.error ?? ''
		})
	}
	return {
		tests: {
			passed: totals.pass ?? 0,
			failed: (totals.fail ?? 0) + (totals.cancelled ?? 0),
			flaky: 0,
			skipped: (totals.skipped ?? 0) + (totals.todo ?? 0)
		},
		failures,
		complete: 'tests' in totals
	}
}

/** Undo the escaping the runner applies to a name on a TAP line. */
function tapText(text) {
	return text.replace(/\\(.)/g, '$1')
}

/**
 * The scalar values of the block under a TAP test line: `---`, then
 * `key: value` lines, then `...`, all at one indentation. A value is either
 * on the line, in single quotes when it is a string, or a `|-` marker with
 * the text on the deeper lines after it, of which the first is kept.
 *
 * @param {string[]} lines
 * @param {number} start index of the line after the test line
 * @param {number} indent
 * @returns {{ details: Record<string, string>, end: number }} `end` is the index of the block's last line, or of the test line when it has no block
 */
function tapDetails(lines, start, indent) {
	const pad = ' '.repeat(indent)
	/** @type {Record<string, string>} */
	const details = {}
	if (lines[start] !== `${pad}---`) return { details, end: start - 1 }
	let index = start + 1
	for (; index < lines.length && lines[index] !== `${pad}...`; index++) {
		const entry = lines[index].startsWith(pad) ? /^(\w+): (.*)$/.exec(lines[index].slice(indent)) : null
		if (!entry) continue
		if (entry[2] === '|-') {
			let next = index + 1
			while (next < lines.length && lines[next].trim() === '') next++
			details[entry[1]] = (lines[next] ?? '').trim()
		} else {
			const quoted = /^'(.*)'$/.exec(entry[2])
			details[entry[1]] = quoted ? quoted[1].replace(/\\(.)/g, '$1') : entry[2]
		}
	}
	return { details, end: index }
}

/**
 * `file` relative to `root` with forward slashes, or `file` itself when it is
 * not inside `root`. Done on the strings so a report written on one platform
 * reads the same on another; a Windows drive path is compared without regard
 * to case, as Windows does.
 *
 * @param {string} root
 * @param {string} file
 */
function relativeTo(root, file) {
	const path = file.replace(/\\/g, '/')
	const base = root.replace(/\\/g, '/').replace(/\/$/, '')
	if (!base) return path
	const fold = /^[A-Za-z]:/.test(base) ? (text) => text.toLowerCase() : (text) => text
	return fold(path).startsWith(`${fold(base)}/`) ? path.slice(base.length + 1) : path
}

/**
 * Flatten a report written by Playwright's JSON reporter.
 *
 * A test's file is the spec file it was collected from, which is the name of
 * the report's outermost suite. The test's own source location is not used
 * for that: a test declared by a helper that several spec files call carries
 * the helper's path there. Paths come out relative to the directory holding
 * the Playwright config, so they read like the paths the scenario table uses.
 *
 * `state` is what happened to a test over all its attempts. Playwright
 * reports three different things as skipped, and only one of them is
 * `skipped` here: a test skipped by its own code, which then also expected
 * to be skipped. The other two are `not-run`: a test the run never reached or
 * was interrupted in, and a test passed over because an earlier one in its
 * serial group failed. Those were meant to run, so their absence is a gap in
 * the result and not a decision the suite made.
 *
 * @param {any} report
 * @returns {{
 *   tests: { file: string, line?: number, title: string, state: 'passed' | 'failed' | 'flaky' | 'skipped' | 'not-run', durationMs: number, firstLine: string }[],
 *   errors: { file: string, firstLine: string }[]
 * }}
 */
export function readPlaywrightReport(report) {
	const config = report?.config ?? {}
	const configDir = String(config.configFile ?? '').replace(/[\\/][^\\/]*$/, '')
	const tests = []
	// `collected` is the spec file as the report spells it, relative to the
	// test directory; `file` is the same file relative to the config.
	const collect = (suite, collected, file, titles) => {
		for (const spec of suite.specs ?? []) {
			for (const test of spec.tests ?? []) {
				const attempts = test.results ?? []
				const last = attempts[attempts.length - 1]
				const error = last?.error ?? last?.errors?.[0]
				tests.push({
					file,
					// Only a line of the spec file itself is a place to rerun from.
					...(spec.file === collected ? { line: spec.line } : {}),
					title: [...titles, spec.title].join(' > '),
					state: playwrightState(test, attempts),
					durationMs: attempts.reduce((sum, attempt) => sum + (attempt.duration ?? 0), 0),
					firstLine: firstLine(error?.message)
				})
			}
		}
		for (const inner of suite.suites ?? []) collect(inner, collected, file, [...titles, inner.title])
	}
	for (const suite of report?.suites ?? []) {
		collect(suite, suite.file, relativeTo(configDir, `${String(config.rootDir ?? '').replace(/\/$/, '')}/${suite.file}`), [])
	}
	const errors = (report?.errors ?? []).map((error) => ({
		file: error?.location?.file ? relativeTo(configDir, error.location.file) : '',
		firstLine: firstLine(error?.message)
	}))
	return { tests, errors }
}

function playwrightState(test, attempts) {
	if (test.status === 'expected') return 'passed'
	if (test.status === 'unexpected') return 'failed'
	if (test.status === 'flaky') return 'flaky'
	return attempts.length > 0 && test.expectedStatus === 'skipped' ? 'skipped' : 'not-run'
}

/** The first line with text in it, without terminal colour codes. */
function firstLine(message) {
	const plain = String(message ?? '').replace(/\u001b\[[0-9;]*m/g, '')
	return plain.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''
}

/**
 * The outcome of one harness run, ready to be read by every scenario that
 * takes its result from it.
 *
 * `problem` is set when the run says nothing reliable about any test: the
 * harness ended before Playwright wrote a report, or it exited non-zero while
 * the report shows nothing that would explain it.
 *
 * @param {{ exitCode: number, durationMs: number, report: any, reportProblem?: string | null }} run
 */
export function readHarnessRun({ exitCode, durationMs, report, reportProblem = null }) {
	if (report === null || reportProblem) {
		return { durationMs, tests: [], errors: [], problem: reportProblem ?? `the harness exited ${exitCode} and left no Playwright report` }
	}
	const { tests, errors } = readPlaywrightReport(report)
	const explained = errors.length > 0 || tests.some((test) => test.state === 'failed' || test.state === 'not-run') || tests.length === 0
	return {
		durationMs,
		tests,
		errors,
		problem: exitCode !== 0 && !explained
			? `the harness exited ${exitCode} although the Playwright report holds no failed test and no error`
			: null
	}
}

/**
 * The result of an e2e scenario, from a harness run.
 *
 * A scenario with `specs` counts only the tests of those files, whether the
 * run was its own or its whole tier's. It is `error`, not `passed`, when the
 * run cannot vouch for it: a listed file from which no test was reported
 * (renamed, failed to load, or not matched), tests that never ran, an error
 * Playwright raised outside any test, or no executed test at all. `failed`
 * means at least one test failed; any of the above is then added as `detail`.
 *
 * `durationMs` is the run's wall time for a run of the scenario's own, and
 * the summed time of its tests' attempts when the result is read out of
 * another scenario's run.
 *
 * @param {Scenario} scenario
 * @param {ReturnType<typeof readHarnessRun>} run
 */
export function scenarioFromHarnessRun(scenario, run) {
	const derived = scenario.derivedFrom ? { derivedFrom: scenario.derivedFrom } : {}
	if (run.problem) {
		return scenarioResult(scenario.name, 'error', scenario.derivedFrom ? 0 : run.durationMs, noTests(), [], { ...derived, detail: run.problem })
	}
	const specs = scenario.specs
	const own = specs ? run.tests.filter((test) => specs.includes(test.file)) : run.tests
	const count = (state) => own.filter((test) => test.state === state).length
	const notRun = count('not-run')
	const tests = { passed: count('passed'), failed: count('failed'), flaky: count('flaky'), skipped: count('skipped') + notRun }
	const failures = own.filter((test) => test.state === 'failed').map(({ file, line, title, firstLine }) => ({
		file, ...(line === undefined ? {} : { line }), title, firstLine
	}))

	const details = []
	const silent = (specs ?? []).filter((spec) => !own.some((test) => test.file === spec))
	if (silent.length > 0) details.push(`no test was reported from ${silent.join(', ')}`)
	if (notRun > 0) details.push(`${notRun} ${notRun === 1 ? 'test' : 'tests'} did not run`)
	const errors = specs ? run.errors.filter((error) => specs.includes(error.file)) : run.errors
	for (const error of errors) details.push(`error outside a test${error.file ? ` in ${error.file}` : ''}: ${error.firstLine}`)
	if (tests.passed + tests.failed + tests.flaky === 0) details.push('no test was executed')

	const status = tests.failed > 0 ? 'failed' : details.length > 0 ? 'error' : 'passed'
	const durationMs = scenario.derivedFrom ? Math.round(own.reduce((sum, test) => sum + test.durationMs, 0)) : run.durationMs
	return scenarioResult(scenario.name, status, durationMs, tests, failures, {
		...derived,
		...(details.length > 0 ? { detail: details.join('; ') } : {})
	})
}

/**
 * The result of a scenario that is an npm script running `node --test`.
 *
 * @param {Scenario} scenario
 * @param {{ exitCode: number, durationMs: number, tap: string | null, root?: string }} run `tap` is the report's text, null when none was written
 */
export function scenarioFromNodeTests(scenario, { exitCode, durationMs, tap, root = '' }) {
	if (tap === null) {
		return scenarioResult(scenario.name, 'error', durationMs, noTests(), [], {
			detail: `npm run ${scenario.script} exited ${exitCode} before the test runner wrote a report`
		})
	}
	const { tests, failures, complete } = readTap(tap, root)
	const details = []
	if (!complete) details.push('the test report has no totals, so the run did not finish')
	if (tests.passed + tests.failed === 0) details.push('no test was executed')
	if (exitCode !== 0 && tests.failed === 0) details.push(`npm run ${scenario.script} exited ${exitCode} although no test failed`)
	const status = tests.failed > 0 ? 'failed' : details.length > 0 ? 'error' : 'passed'
	return scenarioResult(scenario.name, status, durationMs, tests, failures, details.length > 0 ? { detail: details.join('; ') } : {})
}

/**
 * A scenario that could not be attempted, or whose runner could not be
 * started.
 *
 * @param {Scenario} scenario
 * @param {string} detail
 * @param {number} [durationMs]
 */
export function scenarioError(scenario, detail, durationMs = 0) {
	return scenarioResult(scenario.name, 'error', durationMs, noTests(), [], {
		...(scenario.derivedFrom ? { derivedFrom: scenario.derivedFrom } : {}),
		detail
	})
}

/** @returns {Counts} */
function noTests() {
	return { passed: 0, failed: 0, flaky: 0, skipped: 0 }
}

/**
 * One entry of the report's `scenarios`. The counts appear twice on purpose:
 * `passed`, `failed`, `skipped` and `failedTitles` are the flat fields a
 * caller reads without knowing more, `tests` and `failures` carry the rest.
 *
 * @param {string} name
 * @param {'passed' | 'failed' | 'error'} status
 * @param {number} durationMs
 * @param {Counts} tests
 * @param {Failure[]} failures
 * @param {{ derivedFrom?: string, detail?: string }} [extra]
 */
function scenarioResult(name, status, durationMs, tests, failures, extra = {}) {
	return {
		name,
		status,
		durationMs,
		passed: tests.passed,
		failed: tests.failed,
		skipped: tests.skipped,
		failedTitles: failures.map((failure) => `${failure.file} > ${failure.title}`),
		tests,
		failures,
		...extra
	}
}

/**
 * The report. `ok` is true only when every selected scenario passed; a run
 * that selected nothing, or in which a scenario could not produce results,
 * is not a qualification.
 *
 * @param {{
 *   startedAt: Date,
 *   finishedAt: Date,
 *   demo: { commit: string, dirty: boolean },
 *   environment: { node: string, platform: string, arch: string, kit: string | null, svelte: string | null, vite: string | null },
 *   candidates: Candidate[],
 *   scenarios: ReturnType<typeof scenarioResult>[]
 * }} run
 */
export function buildReport({ startedAt, finishedAt, demo, environment, candidates, scenarios }) {
	return {
		schemaVersion: 1,
		startedAt: startedAt.toISOString(),
		finishedAt: finishedAt.toISOString(),
		ok: scenarios.length > 0 && scenarios.every((scenario) => scenario.status === 'passed'),
		platform: `${environment.platform}-${environment.arch}`,
		node: environment.node,
		demo,
		environment,
		candidates: candidates.map(({ name, version, commit, integrity, shasum, tarball }) => ({
			name, version, commit, integrity, shasum, tarball
		})),
		scenarios
	}
}

/** `srd-qualify-12345-1785482486622` -> owning pid in group 1. */
export const COPY_NAME = /^srd-qualify-(\d+)-\d+$/

/**
 * Name of the disposable copy a run makes. It carries the creating pid, like
 * the containers and build directories the e2e harness names after its run,
 * so a copy whose run is gone can be told from a live one.
 *
 * @param {number} pid
 * @param {number} now
 */
export function copyName(pid, now) {
	return `srd-qualify-${pid}-${now}`
}

/**
 * The copies in the temp directory that no run owns any more and nobody asked
 * to keep, which the next run removes.
 *
 * A run that is killed outright cannot remove its copy, and on Windows that
 * is the only way a run is ever terminated from outside, so removal at exit
 * alone would leak a full node_modules per killed run. A copy kept on purpose
 * (a failed run's evidence, or --keep) is marked by its run and never
 * selected. A pid that has been reused reads as alive and its copy stays:
 * the mistake this can make is leaving a directory behind, never deleting one
 * a running qualification is using.
 *
 * @param {string[]} names directory names in the temp directory
 * @param {(pid: number) => boolean} isAlive
 * @param {(name: string) => boolean} isKept true when the copy carries its keep marker
 * @returns {string[]}
 */
export function abandonedCopies(names, isAlive, isKept) {
	return names.filter((name) => {
		const owner = COPY_NAME.exec(name)
		return owner !== null && !isAlive(Number(owner[1])) && !isKept(name)
	})
}

/**
 * The git commands that write one commit's tracked files into the copy.
 *
 * They name the commit by its id: the one the run read once at its start and
 * the report carries. A branch that moves while the run is preparing cannot
 * make the report name one revision and the copy hold another.
 *
 * @param {string} commit full object id of the commit to copy
 * @param {string} copy absolute path of the copy
 * @returns {{ label: string, args: string[] }[]} arguments for `git`, in order
 */
export function exportSteps(commit, copy) {
	if (typeof commit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
		throw new Error(`"${commit}" is not a commit id`)
	}
	return [
		{ label: 'git read-tree', args: ['read-tree', commit] },
		{ label: 'git checkout-index', args: ['checkout-index', '--all', `--prefix=${copy.replace(/\\/g, '/')}/`] }
	]
}
