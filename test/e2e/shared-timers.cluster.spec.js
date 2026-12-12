import { expect, test } from '@playwright/test'
import { cancelPending, recentAlarms, scheduleCustom } from './alarms-helpers.js'
import { confirmAndClick } from './helpers.js'
import { alternate, openStream, withReplicas } from './stream-session.js'

async function openPeer({ scoped, publicVisitor }) {
	const [alarms, jobs] = await Promise.all([
		openStream(await publicVisitor(), 'alarms', 'alarms:log', ['alarms/schedule']),
		openStream(scoped, 'jobs', 'jobs:list', ['jobs/enqueueJob', 'jobs/clearJobs'])
	])
	await expect(alarms.page.getByTestId('al-schedule-section')).toBeVisible()
	await expect(jobs.page.getByTestId('jobs-enqueue-form')).toBeVisible()
	await jobs.page.getByTestId('jobs-duration-input').fill('0.4')
	await jobs.page.getByTestId('jobs-mode-input').selectOption('succeed')
	return { alarms: alarms.page, jobs: jobs.page, streams: { alarms, jobs } }
}

async function emptyQueues(peers) {
	await Promise.all(peers.map(async peer => {
		await expect(peer.jobs.getByTestId('jobs-list-empty')).toBeVisible()
		await expect(peer.jobs.getByTestId('stat-total')).toHaveText('0')
	}))
}

async function runJob(writer, reader, receipts) {
	const receipt = writer.jobs.getByTestId('jobs-receipt')
	await writer.jobs.getByTestId('jobs-enqueue-button').click()
	await expect.poll(async () => {
		const id = (await receipt.innerText()).match(/^Receipt for job ([^.]+)\./)?.[1]
		return Boolean(id && !receipts.has(id))
	}).toBe(true)
	const id = (await receipt.innerText()).match(/^Receipt for job ([^.]+)\./)[1]
	receipts.add(id)
	await Promise.all([writer, reader].map(async peer => {
		const row = peer.jobs.getByTestId('jobs-row')
		await expect(row).toHaveAttribute('data-status', 'committed', { timeout: 12_000 })
		await expect(row).toContainText(id.slice(0, 8))
		await expect(row.getByTestId('jobs-row-result')).toHaveText(/attempt 1/)
		await expect(peer.jobs.getByTestId('stat-committed')).toHaveText('1')
		await expect(peer.jobs.getByTestId('stat-total')).toHaveText('1')
	}))
	await confirmAndClick(reader.jobs.getByTestId('jobs-clear-button'))
	await emptyQueues([writer, reader])
}

async function fireAlarm(writer, reader, since, turn) {
	await scheduleCustom(writer.alarms, 3)
	await expect(reader.alarms.getByTestId('al-pending-at')).toBeVisible()
	const logs = await Promise.all([writer, reader].map(async peer => {
		await expect.poll(async () => (await recentAlarms(peer.alarms, since)).length, { timeout: 12_000 }).toBe(turn + 1)
		await expect(peer.alarms.getByTestId('al-pending-empty')).toBeVisible()
		return recentAlarms(peer.alarms, since)
	}))
	expect(logs[0]).toEqual(logs[1])
	expect(new Set(logs[0].map(row => row.at)).size).toBe(turn + 1)
}

test('scheduled alarms fire once and job receipts match both replicas for two minutes', async ({ browser, baseURL }) => {
	test.setTimeout(300_000)
	await withReplicas(browser, baseURL, async replicas => {
		const peers = await Promise.all(replicas.map(openPeer))
		await cancelPending(peers[0].alarms)
		await expect(peers[1].alarms.getByTestId('al-pending-empty')).toBeVisible()
		await confirmAndClick(peers[0].jobs.getByTestId('jobs-clear-button'))
		await emptyQueues(peers)
		const since = Date.now()
		const receipts = new Set()
		const { samples, pairs, seconds } = await alternate('timer', peers, 16, 8100, async (writer, reader, i) => {
			await Promise.all([fireAlarm(writer, reader, since, i), runJob(writer, reader, receipts)])
		})
		expect(receipts.size).toBe(16)
		for (const { jobs, alarms } of samples) {
			expect(jobs.sent.frames / pairs).toBeLessThanOrEqual(6)
			expect(jobs.sent.bytes / pairs).toBeLessThanOrEqual(1024)
			expect(jobs.received.frames / seconds).toBeLessThanOrEqual(6)
			expect(jobs.received.bytes / seconds).toBeLessThanOrEqual(4096)
			expect(alarms.sent.frames / pairs).toBeLessThanOrEqual(12)
			expect(alarms.sent.bytes / pairs).toBeLessThanOrEqual(2048)
			expect(alarms.received.frames / pairs).toBeLessThanOrEqual(24)
			expect(alarms.received.bytes / pairs).toBeLessThanOrEqual(24576)
		}
	})
})
