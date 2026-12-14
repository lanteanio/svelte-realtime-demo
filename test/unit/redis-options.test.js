import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	REDIS_COMMAND_TIMEOUT_MS,
	REDIS_CONNECT_TIMEOUT_MS,
	REDIS_MAX_RETRIES_PER_REQUEST,
	REDIS_RETRY_MAX_DELAY_MS,
	redisConnectionOptions
} from '../../src/lib/server/redis-options.js'

test('Redis commands and initial connects have finite failure bounds', () => {
	const options = redisConnectionOptions()
	assert.equal(options.lazyConnect, true)
	assert.equal(options.connectTimeout, REDIS_CONNECT_TIMEOUT_MS)
	assert.equal(options.commandTimeout, REDIS_COMMAND_TIMEOUT_MS)
	assert.equal(options.maxRetriesPerRequest, REDIS_MAX_RETRIES_PER_REQUEST)
	assert.ok(options.commandTimeout <= 2000)
})

test('Redis reconnect backoff is capped while allowing recovery', () => {
	const { retryStrategy } = redisConnectionOptions()
	assert.equal(retryStrategy(1), 200)
	assert.equal(retryStrategy(5), 1000)
	assert.equal(retryStrategy(100), REDIS_RETRY_MAX_DELAY_MS)
})

test('Redis reconnectOnError reconnects without replay only on READONLY errors', () => {
	const { reconnectOnError } = redisConnectionOptions()
	assert.equal(reconnectOnError(new Error("READONLY You can't write against a read only replica.")), 1)
	assert.equal(reconnectOnError(new Error('READONLY')), 1)
	assert.equal(reconnectOnError(new Error('CLUSTERDOWN Hash slot not served')), false)
	assert.equal(reconnectOnError(new Error('ERR wrong number of arguments')), false)
	assert.equal(reconnectOnError(/** @type {any} */ (null)), false)
})
