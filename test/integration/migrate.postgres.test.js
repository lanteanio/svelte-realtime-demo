import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('npm run migrate reads .env and lets the shell override it', async (t) => {
	const url = process.env.POSTGRES_TEST_DATABASE_URL
	assert.ok(url, 'POSTGRES_TEST_DATABASE_URL must name a disposable PostgreSQL database')
	// Run the package command against the real migrator without touching the checkout's .env.
	const cwd = await mkdtemp(join(tmpdir(), 'demo-migrate-'))
	t.after(() => rm(cwd, { recursive: true, force: true }))
	await copyFile(new URL('../../package.json', import.meta.url), join(cwd, 'package.json'))
	await mkdir(join(cwd, 'scripts'))
	const migrator = new URL('../../scripts/migrate.mjs', import.meta.url)
	await writeFile(join(cwd, 'scripts/migrate.mjs'), `import ${JSON.stringify(migrator.href)}\n`)
	const file = join(cwd, '.env')
	const env = { ...process.env }
	delete env.DATABASE_URL
	function migrate() {
		const result = spawnSync('npm run migrate', { cwd, env, shell: true, encoding: 'utf8', timeout: 60_000 })
		assert.equal(result.status, 0, result.error?.message ?? result.stderr)
		assert.match(result.stdout, /\[migrate\] schema current/)
	}
	await writeFile(file, `DATABASE_URL=${url}\n`)
	migrate()
	env.DATABASE_URL = url
	await writeFile(file, 'DATABASE_URL=\n')
	migrate()
	await rm(file)
	migrate()
})
