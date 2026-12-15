import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { FAMILY, mergeSiblingsRecord, quoteCmdArg, siblingsOf, windowsNpmCommand } from '../../scripts/siblings.mjs'

/** @type {string[]} */
const dirs = []

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTarget(manifest, installed = {}, record = null) {
	const dir = mkdtempSync(join(tmpdir(), 'demo-siblings-'))
	dirs.push(dir)
	writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, '\t') + '\n')
	mkdirSync(join(dir, 'node_modules'), { recursive: true })
	for (const [name, version] of Object.entries(installed)) {
		const pkgDir = join(dir, 'node_modules', name)
		mkdirSync(pkgDir, { recursive: true })
		writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version }) + '\n')
	}
	if (record !== null) {
		const text = typeof record === 'string' ? record : JSON.stringify(record, null, '\t') + '\n'
		writeFileSync(join(dir, 'node_modules', '.siblings.json'), text)
	}
	return dir
}

test('siblings script lists all five family packages in dependency order', () => {
	assert.deepEqual(FAMILY, [
		'svelte-adapter-uws',
		'svelte-adapter-ws',
		'svelte-adapter-bunserve',
		'svelte-adapter-uws-extensions',
		'svelte-realtime'
	])
})

test('siblingsOf orders depended-on siblings in FAMILY order and omits the target itself', () => {
	const target = makeTarget({
		name: 'svelte-realtime-demo',
		dependencies: {
			'svelte-realtime': '0.6.0-next.93',
			'svelte-adapter-bunserve': '0.0.4-next.0',
			'svelte-adapter-uws-extensions': '0.6.0-next.66',
			'svelte-adapter-ws': '0.0.2-next.0',
			'svelte-adapter-uws': '0.6.0-next.99'
		}
	})
	assert.deepEqual(siblingsOf(target).names, [
		'svelte-adapter-uws',
		'svelte-adapter-ws',
		'svelte-adapter-bunserve',
		'svelte-adapter-uws-extensions',
		'svelte-realtime'
	])
})

test('quoteCmdArg and windowsNpmCommand safely quote Windows cmd.exe arguments', () => {
	assert.equal(quoteCmdArg('pack'), 'pack')
	assert.equal(quoteCmdArg('--loglevel=error'), '--loglevel=error')
	assert.equal(quoteCmdArg(''), '""')
	assert.equal(quoteCmdArg('C:\\Users\\Alice Smith\\Temp\\out'), '"C:\\Users\\Alice Smith\\Temp\\out"')
	assert.equal(quoteCmdArg('C:\\Users\\Alice Smith\\'), '"C:\\Users\\Alice Smith\\\\"')
	assert.equal(quoteCmdArg('C:\\Users\\100%real\\out'), '"C:\\Users\\100"^%"real\\out"')
	assert.equal(quoteCmdArg('%TEMP%\\dir'), '""^%"TEMP"^%"\\dir"')
	assert.equal(quoteCmdArg('a"b&c'), '"a""b&c"')

	assert.equal(
		windowsNpmCommand(['pack', '--pack-destination', 'C:\\Users\\Alice Smith\\Temp\\out', '--loglevel=error']),
		'"npm.cmd pack --pack-destination "C:\\Users\\Alice Smith\\Temp\\out" --loglevel=error"'
	)
	assert.equal(
		windowsNpmCommand(['install', 'C:\\My Repos\\__cuts\\a.tgz', 'C:\\My Repos\\__cuts\\100%b.tgz']),
		'"npm.cmd install "C:\\My Repos\\__cuts\\a.tgz" "C:\\My Repos\\__cuts\\100"^%"b.tgz""'
	)
})

test('mergeSiblingsRecord preserves still-matching entries on --only installs and drops stale or corrupt ones', () => {
	const target = makeTarget(
		{ name: 'svelte-realtime-demo' },
		{
			'svelte-adapter-uws': '0.6.0-next.99',
			'svelte-adapter-ws': '0.0.2-next.1',
			'svelte-realtime': '0.6.0-next.94'
		},
		{
			'svelte-adapter-uws': {
				version: '0.6.0-next.99',
				commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
				tarball: '/cuts/svelte-adapter-uws.tgz'
			},
			'svelte-adapter-ws': {
				version: '0.0.2-next.0',
				commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
				tarball: '/cuts/svelte-adapter-ws-old.tgz'
			},
			'svelte-adapter-bunserve': {
				version: '0.0.4-next.0',
				commit: 'cccccccccccccccccccccccccccccccccccccccc',
				tarball: '/cuts/svelte-adapter-bunserve.tgz'
			},
			'svelte-realtime': {
				version: '0.6.0-next.93',
				commit: 'dddddddddddddddddddddddddddddddddddddddd',
				tarball: '/cuts/svelte-realtime-old.tgz'
			}
		}
	)

	const merged = mergeSiblingsRecord(target, [
		{
			name: 'svelte-realtime',
			version: '0.6.0-next.94',
			commit: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
			file: '/cuts/svelte-realtime-new.tgz'
		}
	])

	assert.deepEqual({ ...merged }, {
		'svelte-adapter-uws': {
			version: '0.6.0-next.99',
			commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
			tarball: '/cuts/svelte-adapter-uws.tgz'
		},
		'svelte-realtime': {
			version: '0.6.0-next.94',
			commit: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
			tarball: '/cuts/svelte-realtime-new.tgz'
		}
	})

	const corrupt = makeTarget({ name: 'app' }, { 'svelte-adapter-uws': '0.6.0-next.99' }, '{bad json')
	const cut = {
		name: 'svelte-adapter-uws',
		version: '0.6.0-next.99',
		commit: '1111111111111111111111111111111111111111',
		file: '/cuts/uws.tgz'
	}
	assert.deepEqual({ ...mergeSiblingsRecord(corrupt, [cut]) }, {
		'svelte-adapter-uws': {
			version: '0.6.0-next.99',
			commit: '1111111111111111111111111111111111111111',
			tarball: '/cuts/uws.tgz'
		}
	})
})
