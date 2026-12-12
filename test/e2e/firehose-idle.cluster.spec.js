import { test } from '@playwright/test'
import { readFile, readdir } from 'node:fs/promises'

// Measurement, not a check: what an idle cluster spends while nobody watches
// any page. Opt-in (MEASURE_FIREHOSE_IDLE=1) because it holds the tier for a
// full minute, and Linux-only because it reads replica CPU from /proc. Run it
// once with the firehose gates and once without to compare the two.

const SETTLE_MS = 20_000
const WINDOW_MS = 60_000
const CHANNELS = { bus: 'uws:pubsub', interest: 'demos:firehose-interest' }
const FIREHOSE_TOPICS = ['demos:topk:event', 'demos:news:view']

test.skip(!process.env.MEASURE_FIREHOSE_IDLE, 'opt-in idle measurement: set MEASURE_FIREHOSE_IDLE=1')

// The replicas of THIS run only. The harness names the run's Redis container
// and its build directory with the same suffix, and other harness runs on
// the same host serve from build-runs too.
async function replicaPids() {
	const suffix = /^srd-test-redis-(.+)$/.exec(process.env.TEST_REDIS_CONTAINER ?? '')?.[1]
	if (!suffix) throw new Error('TEST_REDIS_CONTAINER does not name this run; start it through scripts/run-local-e2e.mjs')
	const entry = `build-runs/srd-build-${suffix}/index.js`
	const pids = []
	for (const pid of await readdir('/proc')) {
		if (!/^\d+$/.test(pid)) continue
		const args = (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).split('\0')
		if (args.includes(entry)) pids.push(pid)
	}
	const expected = Number(process.env.E2E_CLUSTER_REPLICAS ?? 2)
	if (pids.length !== expected) throw new Error(`found ${pids.length} replica processes for ${entry}, expected ${expected}`)
	return pids
}

async function cpuSeconds(pid) {
	const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null)
	if (!stat) return null
	const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
	return (Number(fields[11]) + Number(fields[12])) / 100 // utime + stime in clock ticks
}

function parseInfo(text) {
	const out = {}
	for (const line of text.split('\n')) {
		const i = line.indexOf(':')
		if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trim()
	}
	return out
}

function commandCalls(info) {
	const calls = {}
	for (const [key, value] of Object.entries(info)) {
		if (!key.startsWith('cmdstat_')) continue
		calls[key.slice(8)] = Number(/calls=(\d+)/.exec(value)?.[1] ?? 0)
	}
	return calls
}

test('idle cost of the simulation firehoses with nobody watching', async () => {
	test.setTimeout(SETTLE_MS + WINDOW_MS + 60_000)
	const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis')
	const admin = createRedisClient({ url: process.env.REDIS_URL }).redis
	const sub = createRedisClient({ url: process.env.REDIS_URL }).redis
	const counts = { busMessages: 0, firehoseEvents: 0, interestMessages: 0, unreadable: 0 }
	// News reconciles the story list even when view generation is asleep.
	// Keep the total source rate comparable across releases and show what
	// actually contributed to it.
	const sourceEvents = { viewed: 0, views: 0, retained: 0, retired: 0, other: 0 }
	/** @type {Map<string, number>} bus events per topic */
	const topics = new Map()
	let counting = false
	sub.on('message', (channel, raw) => {
		if (!counting) return
		if (channel === CHANNELS.interest) { counts.interestMessages++; return }
		counts.busMessages++
		let envelope
		try { envelope = JSON.parse(raw) } catch { counts.unreadable++; return }
		const entries = Array.isArray(envelope?.batch) ? envelope.batch : [envelope]
		for (const entry of entries) {
			if (FIREHOSE_TOPICS.includes(entry?.topic)) {
				counts.firehoseEvents++
				sourceEvents[Object.hasOwn(sourceEvents, entry.event) ? entry.event : 'other']++
			}
			const topic = String(entry?.topic)
			topics.set(topic, (topics.get(topic) ?? 0) + 1)
		}
	})
	try {
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
		await sub.subscribe(CHANNELS.bus, CHANNELS.interest)
		const pids = await replicaPids()
		const cpu0 = await Promise.all(pids.map(cpuSeconds))
		const info0 = parseInfo(await admin.info('all'))
		const t0 = performance.now()
		counting = true
		await new Promise((resolve) => setTimeout(resolve, WINDOW_MS))
		counting = false
		const seconds = (performance.now() - t0) / 1000
		const info1 = parseInfo(await admin.info('all'))
		const cpu1 = await Promise.all(pids.map(cpuSeconds))
		const calls0 = commandCalls(info0)
		const calls1 = commandCalls(info1)
		const perCommand = Object.fromEntries(Object.entries(calls1)
			.map(([cmd, n]) => [cmd, +((n - (calls0[cmd] ?? 0)) / seconds).toFixed(2)])
			.filter(([, rate]) => rate > 0)
			.sort((a, b) => b[1] - a[1]))
		const replicaCpuPercent = pids.map((pid, i) => (cpu0[i] === null || cpu1[i] === null)
			? null
			: +(((cpu1[i] - cpu0[i]) / seconds) * 100).toFixed(2))
		const result = {
			replicas: pids.length,
			seconds: +seconds.toFixed(1),
			redisCommandsPerSec: +((Number(info1.total_commands_processed) - Number(info0.total_commands_processed)) / seconds).toFixed(2),
			redisConnectedClients: Number(info1.connected_clients),
			perCommand,
			busMessagesPerSec: +(counts.busMessages / seconds).toFixed(2),
			firehoseEventsPerSec: +(counts.firehoseEvents / seconds).toFixed(2),
			sourceEvents,
			interestBroadcastsPerSec: +(counts.interestMessages / seconds).toFixed(2),
			busTopicsPerSec: Object.fromEntries([...topics]
				.sort((a, b) => b[1] - a[1])
				.slice(0, 15)
				.map(([topic, n]) => [topic, +(n / seconds).toFixed(2)])),
			unreadableBusMessages: counts.unreadable,
			replicaCpuPercent,
			replicaCpuPercentTotal: +replicaCpuPercent.reduce((s, v) => s + (v ?? 0), 0).toFixed(2)
		}
		console.log('FIREHOSE_IDLE ' + JSON.stringify(result))
	} finally {
		await Promise.allSettled([sub.quit(), admin.quit()])
	}
})
