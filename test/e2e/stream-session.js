import { expect, test } from '@playwright/test'
import { setTimeout as delay } from 'node:timers/promises'
import { assertSafeE2ETarget } from '../../scripts/test-target.mjs'
import { waitForWS } from './helpers.js'
import { captureAttachedTopics, setSessionTenant } from './tenants-helpers.js'
import { traffic } from './traffic.js'

// Keep the public and tenant cookies apart, including when a page reloads.
export async function withReplicas(browser, baseURL, run) {
	test.skip(process.env.LOCAL_E2E !== '1' || !process.env.INSTANCE_B, 'requires disposable replicas')
	const origins = [baseURL, process.env.INSTANCE_B].map(url => assertSafeE2ETarget(url, { ALLOW_REMOTE_E2E: '0' }).origin)
	expect(origins[0]).not.toBe(origins[1])
	const contexts = []
	async function visitor(origin, tenant) {
		const context = await browser.newContext({ baseURL: origin })
		contexts.push(context)
		if (tenant) {
			const setup = await context.newPage()
			await setSessionTenant(setup, tenant)
			await setup.close()
		}
		return { context, tenant }
	}
	try {
		const replicas = []
		for (const [i, origin] of origins.entries()) {
			const scoped = await visitor(origin, i === 0 ? 'acme' : 'globex')
			replicas.push({ scoped, publicVisitor: () => visitor(origin, null) })
		}
		await run(replicas)
	} finally {
		await Promise.all(contexts.map(context => context.close()))
	}
}

export async function openStream({ context, tenant }, path, topic, mutations = [], callsPerTurn = 1) {
	const page = await context.newPage()
	const topics = captureAttachedTopics(page)
	const empty = () => Object.fromEntries(mutations.map(name => ['demos/' + name, 0]))
	let calls = empty()
	const read = traffic(page, (text, direction) => {
		if (direction !== 'sent') return false
		let rpc
		try { rpc = JSON.parse(text)?.rpc } catch { return false }
		if (!Object.hasOwn(calls, rpc)) return false
		calls[rpc]++
		return true
	})
	await page.goto('/demos/' + path)
	await waitForWS(page)
	const prefix = tenant ? '@t/' + tenant + '/' : ''
	await expect.poll(() => topics).toContain(prefix + 'demos:' + topic)
	return { page, callsPerTurn, measure() {
		const sample = { ...read(), calls }
		calls = empty()
		return sample
	} }
}

// One pair includes a write from each visitor. Schedule relative to each
// turn's start so a slow handover never shortens a later interval.
export async function alternate(name, peers, turns, interval, action) {
	const sample = peer => Object.fromEntries(Object.entries(peer.streams).map(([key, stream]) => [key, stream.measure()]))
	for (const peer of peers) {
		for (const initial of Object.values(sample(peer))) expect(initial.opened).toBe(1)
	}
	const start = performance.now()
	for (let i = 0; i < turns; i++) {
		const tick = performance.now()
		await action(peers[i % 2], peers[1 - i % 2], i)
		if (i + 1 < turns) await delay(Math.max(0, interval - (performance.now() - tick)))
	}
	const elapsedMs = performance.now() - start
	const samples = peers.map(sample)
	const report = JSON.stringify({ turns, elapsedMs, samples })
	console.log(name.toUpperCase() + '_TRAFFIC ' + report)
	await test.info().attach(name + '-traffic.json', { body: report, contentType: 'application/json' })
	expect(elapsedMs).toBeGreaterThanOrEqual(120_000)
	for (const [i, record] of samples.entries()) {
		for (const [key, { calls, opened, closed }] of Object.entries(record)) {
			expect(opened, key + ' replacement sockets').toBe(0)
			expect(closed, key + ' closed sockets').toBe(0)
			for (const [method, count] of Object.entries(calls)) expect(count, method).toBe(turns / 2 * peers[i].streams[key].callsPerTurn)
		}
	}
	return { samples, pairs: turns / 2, seconds: elapsedMs / 1000 }
}
