import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus'
import { redis } from '$lib/server/redis'
import { createCachedScrape } from './cached-scrape.js'

const outcomes = ['created', 'capacity', 'unconfirmed', 'minute', 'source', 'source_capacity']
const read = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
return {
	redis.call('ZCOUNT', KEYS[1], '(' .. now, '+inf'),
	redis.call('ZCOUNT', KEYS[2], '(' .. now, '+inf'),
	redis.call('HMGET', KEYS[3], unpack(ARGV))
}
`

export const sessionMetrics = createCachedScrape(async () => {
	if (redis.redis.status !== 'ready') return ''
	const [count, unconfirmedCount, totals] = await redis.redis.eval(
		read, 3,
		redis.key('identity-session-slots'), redis.key('identity-session-unconfirmed'),
		redis.key('identity-session-results'), ...outcomes
	)
	const metrics = createMetrics()
	metrics.gauge('demo_identity_sessions', 'Unexpired session capacity reservations across replicas (fleet total; do not sum across replicas).').set(count)
	metrics.gauge('demo_identity_sessions_unconfirmed', 'Unexpired probation sessions awaiting a returning cookie request (fleet total; do not sum across replicas).').set(unconfirmedCount)
	const decisions = metrics.counter('demo_identity_session_issuance_total', 'Shared session issuance decisions (fleet total; do not sum across replicas).', ['result'])
	outcomes.forEach((result, i) => decisions.inc({ result }, Number(totals[i]) || 0))
	return metrics.serialize()
})
