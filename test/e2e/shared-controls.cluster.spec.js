import { test, expect } from '@playwright/test'
import { alternate, openStream, withReplicas } from './stream-session.js'

async function openPeer({ scoped }) {
	const [flags, schema, cron] = await Promise.all([
		openStream(scoped, 'flags', 'flags:banner', ['flags/setFlag']),
		openStream(scoped, 'schema-evolution', 'schema-evolution:counter', ['schema-evolution/incrementCounter']),
		openStream(scoped, 'cluster-cron', 'cluster-cron:tick')
	])
	await expect(flags.page.getByTestId('fl-banner-toggle')).toBeEnabled()
	await expect(schema.page.getByTestId('v1mig-card')).toHaveCount(3)
	await expect(schema.page.getByTestId('v2-provenance')).toHaveText(['loader', 'loader', 'loader'])
	for (const id of ['alpha', 'beta', 'gamma']) {
		await expect(schema.page.getByTestId('v1mig-provenance-' + id)).toHaveText('migrate[1]')
	}
	await expect(cron.page.getByTestId('self-instance-id')).toHaveText(/^[0-9a-f]{16}$/)
	await expect(cron.page.getByTestId('tick-seq').first()).toHaveText(/^#\d+$/)
	return { flags: flags.page, schema: schema.page, cron: cron.page, streams: { flags, schema, cron } }
}

async function publish(page, text) {
	const input = page.getByTestId('fl-banner-text')
	await input.fill(text)
	await input.press('Enter')
}

async function ticks(page) {
	return page.getByTestId('cluster-cron-tick-row').evaluateAll(rows => rows.map(row => ({
		seq: Number(row.querySelector('[data-testid="tick-seq"]').textContent.slice(1)),
		leader: row.getAttribute('data-instance-id')
	})))
}

test('flag text, both schema versions and the elected ticker agree across tenants for two minutes', async ({ browser, baseURL }) => {
	test.setTimeout(240_000)
	await withReplicas(browser, baseURL, async replicas => {
		const peers = await Promise.all(replicas.map(openPeer))
		const [a, b] = peers
		const toggle = a.flags.getByTestId('fl-banner-toggle')
		const enabled = await toggle.isChecked()
		const original = await a.flags.getByTestId('fl-banner-text').inputValue()
		const ids = ['alpha', 'beta', 'gamma']
		const counts = {}
		for (const id of ids) {
			counts[id] = Number(await a.schema.getByTestId('v2-value-' + id).innerText())
			await expect(b.schema.getByTestId('v1mig-value-' + id)).toHaveText(String(counts[id]))
		}
		const identities = await Promise.all(peers.map(peer => peer.cron.getByTestId('self-instance-id').innerText()))
		expect(new Set(identities).size).toBe(2)
		const prefix = 'Update ' + Date.now()
		try {
			await toggle.setChecked(true)
			for (const peer of peers) await expect(peer.flags.getByTestId('fl-promo-banner')).toBeVisible()
			let previous = (await ticks(a.cron))[0].seq
			const { samples, pairs, seconds } = await alternate('control', peers, 32, 4000, async (writer, reader, index) => {
				const id = ids[index % ids.length]
				const value = String(++counts[id])
				const text = prefix + ' turn ' + index + '.'
				await Promise.all([publish(writer.flags, text), writer.schema.getByTestId('bump-' + id).click()])
				await Promise.all([writer, reader].map(async peer => {
					await expect(peer.flags.getByTestId('fl-banner-text')).toHaveValue(text)
					await expect(peer.flags.getByTestId('fl-promo-banner')).toContainText(text)
					for (const panel of ['v2', 'v1mig']) await expect(peer.schema.getByTestId(panel + '-value-' + id)).toHaveText(value)
					await expect(peer.schema.getByTestId('v1mig-provenance-' + id)).toHaveText('live')
				}))
				// Compare the same sequence even if another tick arrives
				// between the two reads. Every intervening tick must agree.
				await expect.poll(async () => (await ticks(writer.cron))[0]?.seq, { timeout: 8000 }).toBeGreaterThan(previous)
				const history = await ticks(writer.cron)
				expect(history.length).toBeLessThanOrEqual(30)
				const latest = history.filter(row => row.seq > previous)
				expect(latest.map(row => row.seq)).toEqual(latest.map((_, i) => previous + latest.length - i))
				for (const row of latest) expect(row.leader).toMatch(/^[0-9a-f]{16}$/)
				const end = latest[0].seq
				await expect.poll(async () => (await ticks(reader.cron)).filter(row => row.seq > previous && row.seq <= end)).toEqual(latest)
				previous = end
			})
			for (const peer of peers) await expect(peer.cron.getByTestId('cluster-cron-tick-row')).toHaveCount(30)
			for (const { flags, schema, cron } of samples) {
				for (const { sent, received } of [flags, schema]) {
					expect(sent.frames / pairs).toBeLessThanOrEqual(4)
					expect(sent.bytes / pairs).toBeLessThanOrEqual(1024)
					expect(received.frames / pairs).toBeLessThanOrEqual(8)
					expect(received.bytes / pairs).toBeLessThanOrEqual(3072)
				}
				expect(cron.sent.frames / pairs).toBeLessThanOrEqual(2)
				expect(cron.sent.bytes / pairs).toBeLessThanOrEqual(512)
				expect(cron.received.frames / seconds).toBeLessThanOrEqual(4)
				expect(cron.received.bytes / seconds).toBeLessThanOrEqual(1024)
			}
		} finally {
			await publish(a.flags, original)
			await expect(b.flags.getByTestId('fl-banner-text')).toHaveValue(original)
			await toggle.setChecked(enabled)
			await expect(b.flags.getByTestId('fl-banner-toggle')).toBeChecked({ checked: enabled })
		}
	})
})
