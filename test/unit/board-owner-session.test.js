import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { LiveError } from 'svelte-realtime/server'
import { anonymousRpcIdentity, anonymousSourceUuid, attachSourceDigest, sourceDigestOf } from '../../src/lib/server/rpc-budget-key.js'

const file = new URL('../../src/lib/server/board-owner-session.js',import.meta.url)
const body = (await readFile(file,'utf8')).replace(/^import .*$/gm,'').replace('export function','function')
function fixture({ id = 'id', anonymous = false, source = 'a'.repeat(64), lookup = async ()=>id, status = 'ready' } = {}) {
	let revoked = false
	const visitor = anonymous
		? (source ? anonymousRpcIdentity({ id }, source) : { id, anonymous: true })
		: attachSourceDigest({ id, anonymous: false }, source)
	const bind = new Function(
		'LiveError','redis','identitySessionKey','sessionRevocation','anonymousSourceUuid','sourceDigestOf','sessionOf',
		body + '; return boardOwnerBinding'
	)(
		LiveError,{redis:{status,hget:lookup}},sid=>'session:'+sid,{refuses:()=>revoked},anonymousSourceUuid,sourceDigestOf,()=>anonymous ? null : 'sid'
	)
	const ctx = { user:{id},ws:{getUserData:()=>visitor} }
	return { bind:()=>bind(ctx), revoke:()=>{ revoked=true } }
}
test('new ownership checks the authoritative session and rechecks local revocation after its read', async () => {
	const waiting = Promise.withResolvers()
	const user = fixture({lookup:()=>waiting.promise})
	const binding = user.bind()
	assert.equal(binding.ownerId,'id')
	assert.equal(binding.sourceId, anonymousSourceUuid('a'.repeat(64), 'board-capacity-source'))
	const verify = binding.verifyActive()
	user.revoke()
	waiting.resolve('id')
	await assert.rejects(verify,{code:'UNAUTHENTICATED'})
	await assert.rejects(fixture({lookup:async()=>null}).bind().verifyActive(),{code:'UNAUTHENTICATED'})
	await assert.rejects(fixture({status:'reconnecting'}).bind().verifyActive(),{code:'UNAVAILABLE'})
	const local = fixture({id:'ephemeral-1',anonymous:true,source:'1'.repeat(64),lookup:()=>{ throw new Error('no Redis read for a local identity') }})
	const reconnected = fixture({id:'ephemeral-2',anonymous:true,source:'1'.repeat(64),lookup:()=>{ throw new Error('no Redis read for a local identity') }})
	const otherSource = fixture({id:'ephemeral-3',anonymous:true,source:'2'.repeat(64)})
	const firstAnon = local.bind()
	assert.equal(firstAnon.ownerId, reconnected.bind().ownerId)
	assert.notEqual(firstAnon.ownerId, 'ephemeral-1')
	assert.notEqual(firstAnon.ownerId, otherSource.bind().ownerId)
	assert.equal(firstAnon.sourceId, fixture({ source: '1'.repeat(64) }).bind().sourceId)
	assert.notEqual(firstAnon.sourceId, otherSource.bind().sourceId)
	await firstAnon.verifyActive()
	assert.throws(()=>fixture({anonymous:true,source:null}).bind(),{code:'UNAUTHENTICATED'})
	local.revoke()
	assert.throws(()=>local.bind(),{code:'UNAUTHENTICATED'})
})
