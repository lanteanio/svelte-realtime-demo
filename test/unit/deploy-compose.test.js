import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { parseEnv } from 'node:util'

const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
const scripts = new URL('../../scripts/', import.meta.url)
const record = `printf '%s\\t' "$@" >> "$PWD/commands.log"
printf '\\n' >> "$PWD/commands.log"
`

for (const mode of ['success', 'custom env', 'smoke failure', 'health timeout', 'jobs schema refused', 'old trace writer']) {
	test(`deployment selects checked Compose files through ${mode}`, async () => {
		const success = mode === 'success' || mode === 'custom env'
		const fixture = await mkdtemp(join(tmpdir(), 'deploy-compose-'))
		try {
			await mkdir(join(fixture, 'scripts'))
			await mkdir(join(fixture, 'bin'))
			for (const name of ['deploy.sh', 'compose-health.sh']) {
				await copyFile(new URL(name, scripts), join(fixture, 'scripts', name))
			}
			for (const name of ['docker-compose.yml', 'docker-compose.rollback.yml', 'compose.yaml', 'docker-compose.override.yml', 'ambient.yml']) {
				await writeFile(join(fixture, name), 'services: {}\n')
			}
			const originalEnv = 'DOMAIN=example.test\nAPP_IMAGE=previous-image # deploy.sh\nAPP_REPLICAS=2 # deploy.sh\n'
			await writeFile(join(fixture, '.env'), originalEnv)
			await writeFile(join(fixture, 'bin', 'git'), `#!/bin/bash
if [ "$1" = rev-parse ]; then echo new-revision; fi
`, { mode: 0o755 })
			await writeFile(join(fixture, 'bin', 'docker'), `#!/bin/bash
${record}
if [ "$1" = compose ]; then
  case " $* " in *" ps "*)
    echo app-container
    if [ ! -f "$PWD/replicas-replaced" ] || [[ "$*" == *rollback.yml* ]]; then echo second-container; fi;;
  esac
  case " $* " in *" up "*) touch "$PWD/replicas-replaced";; esac
  case " $* " in *" scripts/check-jobs-schema.mjs "*) if [ "$FAIL_JOBS_SCHEMA" = 1 ]; then exit 1; fi;; esac
elif [ "$1" = inspect ]; then
  case "$3" in
    *Config.Image*) if [ -f "$PWD/replicas-replaced" ] && [ "$KEEP_OLD_TRACE_WRITER" != 1 ]; then echo svelte-realtime-demo-app:new-revision; else echo previous-image; fi;;
    *State.Running*) echo true;;
    *State.Health*) echo healthy;;
    *) exit 2;;
  esac
fi
`, { mode: 0o755 })
			await writeFile(join(fixture, 'bin', 'node'), `#!/bin/bash
${record}
if [ "$FAIL_SMOKE" = 1 ] && [ ! -f "$PWD/smoke-failed" ]; then
  touch "$PWD/smoke-failed"
  exit 1
fi
`, { mode: 0o755 })
			const run = spawnSync(bash, ['-c', 'export PATH="$PWD/bin:$PATH"; test "$(command -v docker)" = "$PWD/bin/docker" && test "$(command -v git)" = "$PWD/bin/git" && test "$(command -v node)" = "$PWD/bin/node" && exec bash scripts/deploy.sh'], {
				// The outer deadline includes starting each Git Bash process on Windows.
				// The readiness and rollback checks below have their own deadlines.
				cwd: fixture, encoding: 'utf8', timeout: 60_000,
				env: {
					...process.env, COMPOSE_FILE: 'ambient.yml', DEPLOY_BASE_URL: 'https://example.test', APP_REPLICAS: '1',
					COMPOSE_ENV_FILES: mode === 'custom env' ? 'deployment.env' : '', COMPOSE_DISABLE_ENV_FILE: '0',
					DEPLOY_TIMEOUT_SECONDS: mode === 'health timeout' ? '0' : '3',
					FAIL_SMOKE: mode === 'smoke failure' ? '1' : '0',
					KEEP_OLD_TRACE_WRITER: mode === 'old trace writer' ? '1' : '0',
					FAIL_JOBS_SCHEMA: mode === 'jobs schema refused' ? '1' : '0'
				}
			})
			assert.equal(run.error, undefined)
			assert.equal(run.status, success ? 0 : 1, run.stdout + run.stderr)
			if (mode === 'custom env') assert.match(run.stderr, /export APP_IMAGE=svelte-realtime-demo-app:new-revision APP_REPLICAS=1/)
			const savedEnv = await readFile(join(fixture, '.env'), 'utf8')
			if (mode === 'success') {
				assert.deepEqual({ ...parseEnv(savedEnv) }, {
					DOMAIN: 'example.test', APP_IMAGE: 'svelte-realtime-demo-app:new-revision', APP_REPLICAS: '1'
				})
			} else assert.equal(savedEnv, originalEnv)
			const calls = (await readFile(join(fixture, 'commands.log'), 'utf8')).trim().split('\n').map(line => line.trim().split('\t'))
			const compose = calls.filter(args => args[0] === 'compose')
			// The jobs schema check runs with the new image after the migrations
			// and before any replica is recreated.
			const migrate = compose.findIndex(args => args.includes('migrate'))
			const schemaCheck = compose.findIndex(args => args.includes('run') && args.includes('scripts/check-jobs-schema.mjs'))
			const firstUp = compose.findIndex(args => args.includes('up'))
			const beginTraces = compose.findIndex(args => args.includes('--begin-rollout'))
			const finishTraces = compose.findIndex(args => args.includes('--after-drain'))
			if (mode !== 'jobs schema refused') assert.ok(schemaCheck < beginTraces && beginTraces < firstUp)
			if (success) assert.ok(finishTraces > firstUp)
			else assert.equal(finishTraces, -1)
			assert.ok(migrate >= 0 && schemaCheck > migrate, 'the jobs schema check follows the migrations')
			if (mode === 'jobs schema refused') {
				assert.equal(firstUp, -1, 'no replica is recreated after a refused jobs schema')
				assert.equal(compose.some(args => args.includes('docker-compose.rollback.yml')), false, 'nothing to roll back')
				assert.equal(calls.some(args => args[0] !== 'compose' && args.some(arg => arg.includes('deployment-smoke'))), false)
				return
			}
			assert.ok(firstUp > schemaCheck, 'replicas are recreated only after the jobs schema check')
			assert.ok(compose.length >= 5, 'deployment must reach rollout and its checks')
			let rollouts = 0
			for (const args of compose) {
				const files = []
				let index = 1
				while (args[index] === '-f') { files.push(args[index + 1]); index += 2 }
				if (args[index] === 'up') rollouts++
				assert.deepEqual(files, rollouts === 2
					? ['docker-compose.yml', 'docker-compose.rollback.yml']
					: ['docker-compose.yml'], args.join(' '))
			}
			assert.equal(rollouts, success ? 1 : 2)
			for (const command of ['build', 'run', 'up']) assert.ok(compose.some(args => args.includes(command)), command)
			assert.equal(compose.some(args => args.includes('docker-compose.rollback.yml')), !success)
			if (success) assert.ok(compose.some(args => args.includes('logs')))
			if (mode === 'smoke failure') {
				assert.ok(compose.some(args => args.includes('docker-compose.rollback.yml') && args.includes('app=2')))
				assert.ok(compose.some(args => args.includes('docker-compose.rollback.yml') && args.includes('ps')))
				assert.ok(calls.some(args => args.includes('--skip-readiness')))
			}
			if (mode === 'health timeout') assert.ok(compose.some(args => args.at(-2) === 'ps' && args.at(-1) === 'app'))
		} finally {
			await rm(fixture, { recursive: true, force: true })
		}
	})
}

test('the runtime image carries the jobs schema check and what it imports', async () => {
	const root = new URL('../../', import.meta.url)
	const dockerfile = (await readFile(new URL('Dockerfile', root), 'utf8')).replaceAll('\r\n', '\n')
	const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '))
	// Every plain `COPY <sources> <directory>/` of the runtime stage, laid out
	// as the image has it, with the installed node_modules beside it.
	const image = await mkdtemp(join(tmpdir(), 'jobs-check-image-'))
	try {
		for (const [, sources, target] of runtime.matchAll(/^COPY ((?:[\w./-]+ )+)\.\/([\w./-]*\/)$/gm)) {
			await mkdir(join(image, target), { recursive: true })
			for (const source of sources.trim().split(/\s+/)) {
				// A directory source copies its contents, a file lands under its own name.
				const into = (await stat(new URL(source, root))).isDirectory() ? join(image, target) : join(image, target, source.split('/').at(-1))
				await cp(new URL(source, root), into, { recursive: true })
			}
		}
		await symlink(fileURLToPath(new URL('node_modules', root)), join(image, 'node_modules'), 'junction')
		const env = { ...process.env }
		delete env.DATABASE_URL
		const run = spawnSync(process.execPath, ['scripts/check-jobs-schema.mjs'], { cwd: image, encoding: 'utf8', timeout: 15_000, env })
		// Exit 2 is the script's own refusal to run without DATABASE_URL: every
		// import resolved inside the packaged layout.
		assert.equal(run.status, 2, run.stdout + run.stderr)
		assert.match(run.stderr, /DATABASE_URL is required/)
	} finally {
		await rm(image, { recursive: true, force: true })
	}
})
