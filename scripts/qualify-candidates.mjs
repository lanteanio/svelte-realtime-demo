/**
 * Qualify packed library candidates before they are published.
 *
 *   node scripts/qualify-candidates.mjs <candidates.json> [--scenario <name>]... [--report <file>] [--keep]
 *
 * Takes the three packages this app is built on as tarballs, installs them
 * together into a disposable copy of the app at its current commit, runs the
 * scenarios against that copy, and writes a JSON report that names the
 * tarballs by their integrity. Nothing is published and nothing is linked:
 * the tarball is what a registry would serve, so the tarball is what is
 * tested. A linked package would resolve svelte and kit from its own
 * node_modules and the app would load both twice.
 *
 * The rules are in scripts/qualification.mjs. This file does the work around
 * them: reading files, running git, npm and the e2e harness, and cleaning up.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { pidAlive } from './orphan-sweep.mjs'
import {
	InputError,
	SCENARIOS,
	abandonedCopies,
	buildReport,
	checkTarball,
	copyName,
	exportSteps,
	installProblems,
	parseArguments,
	parseCandidates,
	readHarnessRun,
	scenarioError,
	scenarioFromHarnessRun,
	scenarioFromNodeTests,
	selectScenarios,
	withTapReport
} from './qualification.mjs'

const USAGE = [
	'Usage: node scripts/qualify-candidates.mjs <candidates.json> [--scenario <name>]... [--report <file>] [--keep]',
	`Scenarios: ${SCENARIOS.map((scenario) => scenario.name).join(', ')} (default: all)`
].join('\n')

const demoRoot = fileURLToPath(new URL('../', import.meta.url))
// A file the copy carries while it is meant to stay. See abandonedCopies.
const KEEP_MARKER = '.qualify-keep'
// Where the runners' own reports land inside the copy, one file per run.
const RESULTS = 'qualify-results'
// Windows holds a handle on a file for a moment after the process that had it
// open exits, and the copy holds a whole node_modules, so removing it right
// after its last process ends needs the retries.
const REMOVE_TREE = { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }
// How long a stopped child gets to clean up after itself before its whole
// process tree is killed. The harness removes its containers in that time.
const STOP_GRACE_MS = 30_000

class Interrupted extends Error {}

/** @type {import('node:child_process').ChildProcess | null} */
let active = null
/** @type {NodeJS.Signals | null} */
let interrupted = null
/** @type {NodeJS.Timeout | null} */
let killTimer = null

const input = readInput(process.argv.slice(2))
const tempRoot = realpathSync.native(tmpdir())
const copy = join(tempRoot, copyName(process.pid, Date.now()))

for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
	process.on(signal, () => {
		// A second signal means the wait is over.
		if (interrupted) return killTree()
		interrupted = signal
		say(`${signal} received, stopping`)
		stopActive(signal)
	})
}

try {
	process.exitCode = await qualify()
} catch (error) {
	if (!(error instanceof Interrupted)) throw error
	if (input.keep) say(`kept the copy at ${copy}`)
	else await removeCopy()
	process.exitCode = 130
} finally {
	if (killTimer) clearTimeout(killTimer)
}

/**
 * Everything that can be refused before any work is done: the arguments, the
 * candidates file, and each tarball against what the file says about it.
 */
function readInput(argv) {
	try {
		let options
		try {
			options = parseArguments(argv)
		} catch (error) {
			// Only a mistake in the arguments is answered with how to spell them.
			if (error instanceof InputError) error.message += `\n${USAGE}`
			throw error
		}
		const report = resolve(options.report ?? 'qualification-report.json')
		let reportStat
		try {
			reportStat = statSync(report, { throwIfNoEntry: false })
		} catch (error) {
			throw new InputError(`--report ${report} cannot be inspected (${error.code ?? error.message})`)
		}
		if (reportStat?.isDirectory()) {
			throw new InputError(`--report ${report} is a directory; a file path is expected`)
		}
		if (reportStat && !reportStat.isFile()) {
			throw new InputError(`--report ${report} is not a regular file; a file path is expected`)
		}
		// Remove any report an earlier run left at this path before validating
		// scenarios, the candidates file, or tarballs, so a refused run (exit 2)
		// cannot leave an earlier report on disk for a consumer to misread.
		try {
			rmSync(report, { force: true })
		} catch (error) {
			throw new InputError(`--report ${report} cannot be removed (${error.code ?? error.message})`)
		}
		let scenarios
		try {
			scenarios = selectScenarios(options.scenarios)
		} catch (error) {
			if (error instanceof InputError) error.message += `\n${USAGE}`
			throw error
		}
		const file = resolve(options.candidates)
		const candidates = parseCandidates(readable(() => readFileSync(file, 'utf8'), `the candidates file ${file}`))
		// A tarball path is relative to the candidates file, not to wherever
		// the command happens to be run from.
		const tarballs = candidates.map((candidate) => resolve(dirname(file), candidate.tarball))
		candidates.forEach((candidate, index) => {
			checkTarball(candidate, readable(() => readFileSync(tarballs[index]), `${candidate.name}: tarball ${tarballs[index]}`))
		})
		return {
			candidates,
			tarballs,
			scenarios,
			keep: options.keep,
			report
		}
	} catch (error) {
		if (!(error instanceof InputError)) throw error
		console.error(`qualify: ${error.message}`)
		process.exit(2)
	}
}

/**
 * The result of `read`, with a failure to read turned into a refusal that
 * says which input it was.
 *
 * @template T
 * @param {() => T} read
 * @param {string} what
 * @returns {T}
 */
function readable(read, what) {
	try {
		return read()
	} catch (error) {
		throw new InputError(`${what} cannot be read (${error.code ?? error.message})`)
	}
}

async function qualify() {
	const startedAt = new Date()
	await removeAbandonedCopies()

	const demo = {
		commit: (await capture('git', ['rev-parse', 'HEAD'])).trim(),
		dirty: (await capture('git', ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no'])).trim() !== ''
	}
	if (demo.dirty) say('the working tree has uncommitted changes; the copy is of HEAD and does not include them')

	const environment = {
		node: process.version,
		platform: process.platform,
		arch: process.arch,
		kit: /** @type {string | null} */ (null),
		svelte: /** @type {string | null} */ (null),
		vite: /** @type {string | null} */ (null)
	}

	let scenarios
	try {
		await prepareCopy(demo.commit)
		environment.kit = installedVersion('@sveltejs/kit')
		environment.svelte = installedVersion('svelte')
		environment.vite = installedVersion('vite')
		scenarios = await runScenarios()
	} catch (error) {
		if (error instanceof Interrupted) throw error
		// The copy could not be made ready, so no scenario has anything to say
		// about the candidates. Each one is reported as such rather than left
		// out, so the report still lists what was asked for.
		console.error(`qualify: ${error.message}`)
		scenarios = input.scenarios.map((scenario) => scenarioError(scenario, `not run: ${error.message}`))
	}

	const report = buildReport({
		startedAt,
		finishedAt: new Date(),
		demo,
		environment,
		candidates: input.candidates,
		scenarios
	})
	mkdirSync(dirname(input.report), { recursive: true })
	writeFileSync(input.report, `${JSON.stringify(report, null, '\t')}\n`)

	console.log('\nQualification summary')
	for (const scenario of scenarios) {
		const { passed, failed, flaky, skipped } = scenario.tests
		const from = 'derivedFrom' in scenario ? `, read from ${scenario.derivedFrom}` : ''
		console.log(`  ${scenario.status.toUpperCase().padEnd(6)}  ${scenario.name}: ${passed} passed, ${failed} failed, ${flaky} flaky, ${skipped} skipped${from}`)
		if ('detail' in scenario) console.log(`          ${scenario.detail}`)
		for (const title of scenario.failedTitles) console.log(`          ${title}`)
	}
	console.log(`  report: ${input.report}`)

	if (report.ok && !input.keep) {
		await removeCopy()
	} else if (existsSync(copy)) {
		// The copy is the evidence: it holds the runners' reports and what
		// the failed tests left, see keepArtifacts.
		writeFileSync(join(copy, KEEP_MARKER), '')
		say(`kept the copy at ${copy}`)
	}
	return report.ok ? 0 : 1
}

/**
 * Make the copy and put the candidates into it.
 *
 * The copy sits in the OS temp directory, outside every checkout, because a
 * directory inside one resolves a package it does not have from the
 * node_modules above it: a candidate that forgot to declare a dependency
 * would pass here and fail for everyone who installs it.
 */
async function prepareCopy(commit) {
	for (let dir = dirname(copy); ; dir = dirname(dir)) {
		const above = join(dir, 'node_modules')
		if (existsSync(above)) {
			throw new Error(
				`${above} exists and would satisfy imports the copy does not install itself. ` +
				'Remove it, or point TMPDIR (TEMP on Windows) at a directory with no node_modules above it.'
			)
		}
		if (dirname(dir) === dir) break
	}

	say(`copying ${commit.slice(0, 12)} to ${copy}`)
	mkdirSync(copy)
	if (input.keep) writeFileSync(join(copy, KEEP_MARKER), '')
	// The tracked files of that commit, written by git itself: no
	// node_modules, no untracked or ignored files, and none of the working
	// tree's uncommitted edits. The commit is read into an index of its own,
	// so the checkout's index, which may hold staged changes, is neither
	// used nor touched. It is named by the id read at the start of the run,
	// the one the report carries, not by HEAD a second time.
	const index = `${copy}.index`
	const exportEnv = { ...process.env, GIT_INDEX_FILE: index }
	try {
		for (const step of exportSteps(commit, copy)) {
			await must(step.label, 'git', step.args, { cwd: demoRoot, env: exportEnv })
		}
	} finally {
		rmSync(index, { force: true })
	}
	mkdirSync(join(copy, RESULTS))

	const npm = npmCommand()
	say('installing the locked dependencies')
	await must('npm ci', npm[0], [...npm.slice(1), 'ci', '--no-audit', '--no-fund'])
	// All three in one install, so npm resolves the ranges they declare on
	// each other against the candidates and not against what the lockfile had.
	say('installing the candidates')
	await must('npm install of the candidates', npm[0], [...npm.slice(1), 'install', '--no-audit', '--no-fund', ...input.tarballs])

	const lock = JSON.parse(readFileSync(join(copy, 'package-lock.json'), 'utf8'))
	const installed = Object.fromEntries(input.candidates.map(({ name }) => [name, installedVersion(name)]))
	const problems = installProblems(input.candidates, lock, installed)
	if (problems.length > 0) throw new Error(`the copy does not hold the candidates: ${problems.join('; ')}`)
	for (const { name, version, integrity } of input.candidates) say(`installed ${name}@${version} ${integrity}`)
}

/** Version of a package installed in the copy, or null when it is absent. */
function installedVersion(name) {
	try {
		return JSON.parse(readFileSync(join(copy, 'node_modules', name, 'package.json'), 'utf8')).version ?? null
	} catch {
		return null
	}
}

async function runScenarios() {
	const results = []
	// Harness runs by the name of the scenario that owns them. A scenario read
	// out of its whole tier's run finds that run here, or starts it.
	/** @type {Map<string, ReturnType<typeof readHarnessRun>>} */
	const harnessRuns = new Map()
	for (const scenario of input.scenarios) {
		console.log(`\n> qualify: ${scenario.name}`)
		try {
			if (scenario.runner === 'npm') {
				results.push(await runNodeTests(scenario))
				continue
			}
			const owner = input.scenarios.find((other) => other.name === (scenario.derivedFrom ?? scenario.name))
			const ran = harnessRuns.has(owner.name)
			if (owner !== scenario) say(`read from the ${owner.name} run${ran ? '' : ', which starts now'}`)
			else if (ran) say('already run, for the scenarios read from it')
			if (!ran) harnessRuns.set(owner.name, await runHarness(owner))
			results.push(scenarioFromHarnessRun(scenario, harnessRuns.get(owner.name)))
		} catch (error) {
			if (error instanceof Interrupted) throw error
			console.error(error)
			results.push(scenarioError(scenario, `the runner could not be started: ${error.message}`))
		}
	}
	return results
}

/** @param {import('./qualification.mjs').Scenario} scenario */
async function runNodeTests(scenario) {
	const tapFile = join(copy, RESULTS, `${scenario.name}.tap`)
	const npm = npmCommand()
	const started = Date.now()
	const exitCode = await run(npm[0], [...npm.slice(1), 'run', scenario.script], {
		env: { ...process.env, NODE_OPTIONS: withTapReport(process.env.NODE_OPTIONS, tapFile) }
	})
	return scenarioFromNodeTests(scenario, {
		exitCode,
		durationMs: Date.now() - started,
		tap: existsSync(tapFile) ? readFileSync(tapFile, 'utf8') : null,
		root: copy
	})
}

/**
 * One run of the e2e harness in the copy: the scenario's spec files, or its
 * whole tier.
 *
 * The harness forwards arguments after the tier to Playwright, which is how
 * the JSON reporter is added next to the line reporter the terminal shows.
 * Per-test results are read from the file that reporter writes, never from
 * the terminal output.
 *
 * @param {import('./qualification.mjs').Scenario} scenario
 */
async function runHarness(scenario) {
	const jsonFile = join(copy, RESULTS, `${scenario.name}.json`)
	/** @type {NodeJS.ProcessEnv} */
	const env = {
		...process.env,
		E2E_CLUSTER_REPLICAS: '4',
		PLAYWRIGHT_JSON_OUTPUT_NAME: jsonFile
	}
	// Either of these, inherited from the caller, would send the JSON report
	// somewhere other than the file read below.
	delete env.PLAYWRIGHT_JSON_OUTPUT_FILE
	delete env.PLAYWRIGHT_JSON_OUTPUT_DIR
	const started = Date.now()
	const exitCode = await run(process.execPath, [
		'scripts/run-local-e2e.mjs', scenario.tier, '--reporter=line,json', ...(scenario.specs ?? [])
	], { env })
	const durationMs = Date.now() - started
	await keepArtifacts(scenario.name)

	let report = null
	let reportProblem = null
	if (existsSync(jsonFile)) {
		try {
			report = JSON.parse(readFileSync(jsonFile, 'utf8'))
		} catch (error) {
			reportProblem = `the Playwright report could not be read (${error.message}); the harness exited ${exitCode}`
		}
	}
	return readHarnessRun({ exitCode, durationMs, report, reportProblem })
}

/**
 * Move what a failed harness run left for its failed tests (traces,
 * screenshots, videos) to a place the next harness run leaves alone.
 *
 * The harness keeps them in test-results/srd-build-<pid>-<timestamp> and
 * removes that directory itself after a clean run. Its next run in the same
 * directory removes every such directory whose pid is gone, which by then
 * includes the one a failed run kept on purpose. A qualification runs the
 * harness several times in one copy, so without this only the last run's
 * evidence would still be there when the copy is kept.
 *
 * @param {string} name the scenario the harness run belongs to
 */
async function keepArtifacts(name) {
	const from = join(copy, 'test-results')
	let left
	try {
		left = readdirSync(from).filter((entry) => entry.startsWith('srd-build-'))
	} catch {
		return
	}
	for (const [index, entry] of left.entries()) {
		const to = join(copy, RESULTS, index === 0 ? `${name}-artifacts` : `${name}-artifacts-${index + 1}`)
		// As with removal, Windows may hold the directory for a moment after
		// the harness and its browser have exited.
		for (let attempt = 1; ; attempt++) {
			try {
				renameSync(join(from, entry), to)
				say(`what the failed tests left (traces, screenshots, videos) is in ${to}`)
				break
			} catch (error) {
				if (attempt === 10) {
					console.error(`qualify: could not move ${join(from, entry)}: ${error.message}`)
					break
				}
				await delay(250)
			}
		}
	}
}

/**
 * How to start npm without a shell, as [command, ...leading arguments].
 *
 * The candidates are handed to npm as file paths, and a path cannot be put on
 * a shell command line safely: it may hold spaces or characters the shell
 * acts on. On Windows `npm` is a .cmd file, which node only starts through a
 * shell, so npm's JavaScript entry point is run with this node instead. It is
 * taken from npm itself when this command was started by `npm run`, and
 * otherwise found the way the `npm` launcher finds it: next to the launcher
 * on Windows, behind the `npm` link elsewhere.
 *
 * @returns {string[]}
 */
function npmCommand() {
	const fromNpm = process.env.npm_execpath
	if (fromNpm && basename(fromNpm) === 'npm-cli.js' && existsSync(fromNpm)) return [process.execPath, fromNpm]
	const dirs = [dirname(process.execPath), ...(process.env.PATH ?? '').split(delimiter).filter(Boolean)]
	for (const dir of dirs) {
		const beside = join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
		if (existsSync(beside)) return [process.execPath, beside]
		const launcher = join(dir, 'npm')
		if (process.platform !== 'win32' && existsSync(launcher)) {
			const target = realpathSync(launcher)
			return target.endsWith('.js') ? [process.execPath, target] : [target]
		}
	}
	throw new Error('npm was not found next to node or on PATH. Start this command with `npm run qualify --` so npm can say where it is.')
}

/**
 * Remove copies left in the temp directory by runs that are gone.
 */
async function removeAbandonedCopies() {
	let names
	try {
		names = readdirSync(tempRoot)
	} catch {
		return
	}
	const abandoned = abandonedCopies(names, pidAlive, (name) => existsSync(join(tempRoot, name, KEEP_MARKER)))
	if (abandoned.length === 0) return
	say(`removing ${abandoned.length} ${abandoned.length === 1 ? 'copy' : 'copies'} left in ${tempRoot} by runs that are gone`)
	for (const name of abandoned) {
		await rm(join(tempRoot, name), REMOVE_TREE)
			.catch((error) => console.error(`qualify: could not remove ${name}: ${error.message}`))
	}
}

async function removeCopy() {
	if (!existsSync(copy)) return
	say(`removing ${copy}`)
	// A failure here does not change the result. The next run removes what is
	// left, because the pid in the directory's name is then gone.
	await rm(copy, REMOVE_TREE)
		.catch((error) => console.error(`qualify: could not remove ${copy}: ${error.message}`))
}

function say(message) {
	console.log(`qualify: ${message}`)
}

/**
 * Run a command to its end and resolve its exit code. The copy is the working
 * directory unless another is given. Output goes to this terminal.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<number>}
 */
function run(command, args, { cwd = copy, env = process.env } = {}) {
	if (interrupted) return Promise.reject(new Interrupted())
	return new Promise((done, fail) => {
		const child = spawn(command, args, {
			cwd,
			env,
			stdio: ['ignore', 'inherit', 'inherit'],
			// Outside Windows the child leads a process group of its own. A
			// Ctrl+C in the terminal then reaches only this process, which
			// passes it to the whole group once. Without the group, the
			// terminal would deliver it to every descendant and this process
			// could not tell whether passing it on would be a second delivery;
			// the harness cleans up on the first signal and dies on a second.
			detached: process.platform !== 'win32'
		})
		active = child
		child.once('error', (error) => {
			active = null
			fail(error)
		})
		child.once('exit', (code) => {
			active = null
			if (interrupted) fail(new Interrupted())
			// A child ended by a signal nobody here sent has no exit code.
			else done(code ?? 1)
		})
	})
}

/**
 * Like run, but a non-zero exit is an error naming the step.
 *
 * @param {string} label
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 */
async function must(label, command, args, options) {
	const code = await run(command, args, options)
	if (code !== 0) throw new Error(`${label} failed with exit ${code}`)
}

/**
 * Standard output of a short git query run in this checkout.
 *
 * @param {string} command
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function capture(command, args) {
	return new Promise((done, fail) => {
		const child = spawn(command, args, { cwd: demoRoot, stdio: ['ignore', 'pipe', 'inherit'] })
		let out = ''
		child.stdout.on('data', (chunk) => { out += chunk })
		child.once('error', fail)
		child.once('close', (code) => {
			if (code === 0) done(out)
			else {
				const subcommand = args.find((arg) => !arg.startsWith('-')) ?? args[0]
				fail(new Error(`${command} ${subcommand} failed with exit ${code}`))
			}
		})
	})
}

/**
 * Ask the running child to stop, and kill its process tree if it has not
 * ended within the grace period.
 *
 * On Windows there is nothing to send: a console Ctrl+C has already reached
 * every process attached to the console, the child included, and node cannot
 * deliver a signal a Windows process could handle. Elsewhere the signal goes
 * to the child's process group, translating SIGHUP to SIGTERM so test
 * harnesses that trap only SIGINT and SIGTERM still run container cleanup.
 *
 * @param {NodeJS.Signals} signal
 */
function stopActive(signal) {
	if (!active) return
	if (process.platform !== 'win32') {
		const forward = signal === 'SIGHUP' ? 'SIGTERM' : signal
		try {
			process.kill(-active.pid, forward)
		} catch { /* the group ended on its own */ }
	}
	killTimer = setTimeout(killTree, STOP_GRACE_MS)
}

function killTree() {
	if (!active) return
	if (process.platform === 'win32') {
		spawn('taskkill', ['/pid', String(active.pid), '/T', '/F'], { stdio: 'ignore' }).once('error', () => {})
	} else {
		try {
			process.kill(-active.pid, 'SIGKILL')
		} catch { /* already gone */ }
	}
}
