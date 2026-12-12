import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sessionHelp } from '../../src/lib/visitor-identity.js'

test('a session unavailable during page load asks for a later retry without blaming cookies', () => {
	assert.match(sessionHelp(true), /Reload in a few minutes/)
	assert.doesNotMatch(sessionHelp(true), /cookie/i)
})

test('a session missing on the socket offers cookie and server recovery steps', () => {
	assert.match(sessionHelp(false), /Allow cookies for this site and reload/)
	assert.match(sessionHelp(false), /already allowed.*reloading in a few minutes/)
})
