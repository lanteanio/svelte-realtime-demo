import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { access, constants, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
const root = new URL('../../', import.meta.url)

if (process.platform !== 'win32') {
	test('operators can execute the deployment, reset and certificate scripts directly', async () => {
		for (const script of ['deploy', 'reset-all', 'reset-db', 'reset-redis', 'init-certs', 'renew-certs']) {
			await access(new URL(`scripts/${script}.sh`, root), constants.X_OK)
		}
	})
}

for (const [script, mode, commands, status] of /** @type {Array<[string, string, string[], number]>} */ ([
	['reset-all.sh', 'success', ['ps', 'stop', 'exec', 'start', 'ps'], 0],
	['reset-all.sh', 'reset failure', ['ps', 'stop', 'exec', 'start', 'ps'], 7],
	['reset-all.sh', 'health timeout', ['ps', 'stop', 'exec', 'start', 'ps'], 1],
	['reset-db.sh', 'success', ['exec'], 0],
	['reset-redis.sh', 'success', ['exec'], 0],
	['renew-certs.sh', 'success', ['exec', 'exec'], 0],
	['renew-certs.sh', 'certificate failure', ['exec', 'exec', 'ps'], 1],
	['init-certs.sh', 'success', ['run'], 0]
])) {
	test(`${script} selects the base Compose file through ${mode}`, async () => {
		const fixture = await mkdtemp(join(tmpdir(), 'ops-compose-'))
		try {
			await mkdir(join(fixture, 'scripts'))
			await mkdir(join(fixture, 'bin'))
			for (const name of new Set([script, 'compose-health.sh', 'reset-lib.sh'])) {
				const source = await readFile(new URL(`scripts/${name}`, root), 'utf8')
				await writeFile(join(fixture, 'scripts', name), source.replace(/\r\n/g, '\n'))
			}
			for (const name of ['docker-compose.yml', 'compose.yaml', 'docker-compose.override.yml', 'ambient.yml']) {
				await writeFile(join(fixture, name), 'services: {}\n')
			}
			await writeFile(join(fixture, '.env'), 'COMPOSE_FILE=ambient.yml\nCOMPOSE_PROJECT_NAME=maintenance-test\n')
			await writeFile(join(fixture, 'bin', 'docker'), `#!/bin/bash
if [ "$1" = compose ]; then
  printf '%s\\0' "$@" >> "$PWD/commands.log"
  printf '\\0' >> "$PWD/commands.log"
  case " $* " in
    *" ps "*) echo app-container;;
    *" exec "*" redis "*) [ "$TEST_MODE" != 'reset failure' ] || exit 7;;
    *" /usr/local/bin/verify-served-cert "*) [ "$TEST_MODE" != 'certificate failure' ] || exit 8;;
  esac
elif [ "$1" = inspect ]; then
  case "$3" in
    *State.Running*) echo true;;
    *State.Health*) echo healthy;;
    *) exit 2;;
  esac
else
  exit 3
fi
`, { mode: 0o755 })
			const run = spawnSync(bash, ['-c', 'export PATH="$PWD/bin:$PATH"; test "$(command -v docker)" = "$PWD/bin/docker" && exec bash "scripts/$1" example.test test@example.test', '--', script], {
				cwd: fixture, encoding: 'utf8', timeout: 15_000,
				env: { ...process.env, COMPOSE_FILE: 'ambient.yml', COMPOSE_PROJECT_NAME: 'maintenance-test', CONFIRM: 'yes', TEST_MODE: mode, RESET_START_TIMEOUT_SECONDS: mode === 'health timeout' ? '0' : '3' }
			})
			assert.equal(run.error, undefined)
			assert.equal(run.status, status, run.stdout + run.stderr)
			const calls = (await readFile(join(fixture, 'commands.log'), 'utf8')).split('\0\0').filter(Boolean).map(call => call.split('\0'))
			for (const args of calls) assert.deepEqual(args.slice(0, 3), ['compose', '-f', 'docker-compose.yml'], args.join(' '))
			const executed = calls.map(args => args[3])
			let cursor = 0
			for (const command of commands) {
				cursor = executed.indexOf(command, cursor)
				assert.notEqual(cursor, -1, `must reach ${command}: ${executed.join(' ')}`)
				cursor++
			}
			if (script === 'reset-all.sh' && mode === 'success') assert.equal(calls.filter(args => args[3] === 'exec').length, 2)
		} finally {
			await rm(fixture, { recursive: true, force: true })
		}
	})
}

test('maintenance checks reject missing healthchecks, firewall jumps and changed containers', async () => {
	const fixture = await mkdtemp(join(tmpdir(), 'maintenance-'))
	try {
		const run = spawnSync(bash, ['-s'], {
			cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, FIXTURE: fixture },
			input: `set -euo pipefail
export MAINT_RECORD_DIR="$(cd "$FIXTURE" && pwd)/record"
export MAINT_EXPECTED_KERNEL=kernel MAINT_EXPECTED_REPLICAS=2 MAINT_BASE_URL=https://example.test
test() {
  case "$*" in "-f /boot/"*|"! -e /var/run/reboot-required") return 0;; esac
  builtin test "$@"
}
systemctl() { :; }
journalctl() { :; }
uname() { echo kernel; }
git() { echo revision; }
iptables() { :; }
ip6tables() { [ "$FAIL" != firewall ]; }
curl() { echo "\${@: -1}" >> "$FIXTURE/probes"; }
docker() {
  case "$*" in
    "compose -f docker-compose.yml ps -a -q app") printf 'first\\nsecond\\n';;
    "compose -f docker-compose.yml ps -a -q "*) echo "$7";;
    inspect*)
      case "$3" in
        *Health*) if [ "$4" = second ] && [ "$FAIL" = rollback ]; then echo 'true none'; else echo 'true healthy'; fi;;
        *Running*) echo true;;
        *Image*) if [ "$4" = postgres ] && [ "$FAIL" = replacement ]; then echo changed; else echo original; fi;;
        *) return 2;;
      esac;;
    *) return 3;;
  esac
}
export -f test systemctl journalctl uname git iptables ip6tables curl docker
if FAIL=firewall bash scripts/compose-health.sh baseline; then exit 10; fi
if FAIL=rollback MAINT_RECORD_DIR="$MAINT_RECORD_DIR-bad" bash scripts/compose-health.sh baseline; then exit 11; fi
FAIL=none bash scripts/compose-health.sh baseline
if FAIL=rollback bash scripts/compose-health.sh postflight; then exit 12; fi
if FAIL=replacement bash scripts/compose-health.sh postflight; then exit 13; fi
FAIL=none bash scripts/compose-health.sh postflight
`
		})
		assert.equal(run.error, undefined)
		assert.equal(run.status, 0, run.stdout + run.stderr)
		assert.equal(run.stderr.match(/app has no healthcheck/g)?.length, 2)
		const probes = await readFile(join(fixture, 'probes'), 'utf8')
		assert.deepEqual(probes.trim().split(/\r?\n/), ['https://example.test/healthz', 'https://example.test/readyz'])
	} finally {
		await rm(fixture, { recursive: true, force: true })
	}
})
