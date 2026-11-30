import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { LiveError } from 'svelte-realtime/server'

const file = new URL('../../src/lib/server/board-owner-session.js',import.meta.url)
const body = (await readFile(file,'utf8')).replace(/^import .*$/gm,'').replace('export function','function')
function fixture({ anonymous = false, lookup = async ()=>'id', status = 'ready' } = {}) {
	let revoked = false
	const visitor = { id:'id', anonymous }
	const bind = new Function('LiveError','redis','identitySessionKey','sessionRevocation','sessionOf', body + '; return boardOwnerBinding')(
		LiveError,{redis:{status,hget:lookup}},sid=>'session:'+sid,{refuses:()=>revoked},()=>anonymous ? null : 'sid'
	)
	const ctx = { user:{id:'id'},ws:{getUserData:()=>visitor} }
	return { bind:()=>bind(ctx), revoke:()=>{ revoked=true } }
}
test('new ownership checks the authoritative session and rechecks local revocation after its read', async () => {
	const waiting = Promise.withResolvers()
	const user = fixture({lookup:()=>waiting.promise})
	const binding = user.bind()
	assert.equal(binding.ownerId,'id')
	const verify = binding.verifyActive()
	user.revoke()
	waiting.resolve('id')
	await assert.rejects(verify,{code:'UNAUTHENTICATED'})
	await assert.rejects(fixture({lookup:async()=>null}).bind().verifyActive(),{code:'UNAUTHENTICATED'})
	await assert.rejects(fixture({status:'reconnecting'}).bind().verifyActive(),{code:'UNAVAILABLE'})
	const local = fixture({anonymous:true,lookup:()=>{ throw new Error('no Redis read for a local identity') }})
	await local.bind().verifyActive()
	local.revoke()
	assert.throws(()=>local.bind(),{code:'UNAUTHENTICATED'})
})
