import { test, expect } from '@playwright/test'
import { callRpc } from './ws-rpc.js'
import { connect, control, envelopes, visitor } from './visitor-sockets.js'

// The app's topic gates (the org audit logs and the members-only chat room)
// driven over raw sockets, the way a client that skips the UI would.
//
// Two layers answer here:
// - Stream RPCs (auditLog, __data, __presence) and write RPCs (appendEntry,
//   sendMessage) run the app gate (topicDenial, inside the subscribe hooks
//   realtime() returns, the chat room guard, and the write handlers) before
//   any loader or mutation, returning FORBIDDEN for foreign org logs and the
//   private room.
// - Pre-grant raw subscribe frames to topics the app gate ALLOWS (the
//   visitor's own org audit log before calling auditLog, and an open chat
//   room before calling __data), plus pre-grant resume on the visitor's own
//   org audit log, prove the adapter's strict grant check is armed: with
//   strict mode off, the adapter would pass those frames to the app hook,
//   which allows them, so only the missing grant refuses them. Repeating
//   the same raw subscribe (and resume on the own org audit log) after the
//   stream RPC grants the topic serves as the positive control.
// - Raw subscribes for foreign org logs, other-tenant and nested @t/
//   prefixes, and the private chat room (plus resume for the foreign org
//   log) verify that those topics stay closed on the wire; because the app
//   gate also refuses them, the app gate's own refusals are pinned directly
//   in test/unit/subscribe-gates.test.js.
//
// Neither topic family (audit:* in src/live/demos/denials.js, demos:chat:* in
// src/live/demos/chat.js) declares a derived stream, effect, aggregate, replay
// buffer, or delta stream; test/unit/subscribe-gates.test.js pins that
// invariant statically across src/live/.
//
// Every refusal is read against a sentinel delivered to the same socket on a
// topic it may see, sent after the refused attempt, so an absence is only
// read once the socket has received what came after it. Sentinels match a
// topic delivery, never an RPC reply.

const wireTopic = (tenant, topic) => (tenant ? `@t/${tenant}/${topic}` : topic)
const otherTenant = (tenant) => (tenant === 'acme' ? 'globex' : 'acme')
const label = (tenant) => (tenant ? `with tenant ${tenant}` : 'without a tenant')

/** Whether `socket` received an `event` on `topic` whose data passes `match`. */
function delivered(socket, topic, event, match) {
	return envelopes(socket.frames).some((e) => e?.topic === topic && e.event === event && match(e.data))
}

test.describe('topic gates on the wire', () => {
	for (const tenant of [null, 'acme', 'globex']) {
		test(`another org's audit log stays closed ${label(tenant)}`, async ({ playwright, baseURL }) => {
			const sockets = []
			try {
				const foreign = [`globex-only-${crypto.randomUUID()}`, `globex-only-${crypto.randomUUID()}`]
				const own = [`acme-own-${crypto.randomUUID()}`, `acme-own-${crypto.randomUUID()}`]
				const writer = await connect(baseURL, await visitor(playwright, baseURL, { org: 'globex', tenant }), sockets)
				const outsider = await connect(baseURL, await visitor(playwright, baseURL, { org: 'acme', tenant }), sockets)

				await callRpc(writer.ws, 'demos/denials/appendEntry', ['globex', foreign[0]])
				await callRpc(outsider.ws, 'demos/denials/appendEntry', ['acme', own[0]])

				const ownWire = wireTopic(tenant, 'audit:acme')
				const foreignWire = wireTopic(tenant, 'audit:globex')
				const subscribe = (topic, ref) => control(outsider, { type: 'subscribe', topic, ref }, (e) => e?.ref === ref && (e.type === 'subscribed' || e.type === 'subscribe-denied'))

				// Strict grant check discriminator: the app gate allows audit:acme
				// for an acme visitor, so before calling auditLog only the adapter's
				// strict grant check refuses raw subscribe and resume for ownWire.
				expect((await subscribe(ownWire, 'own-before-grant')).type).toBe('subscribe-denied')
				const preResumeAt = outsider.frames.length
				await control(outsider, {
					type: 'resume',
					sessionId: crypto.randomUUID(),
					lastSeenSeqs: { [ownWire]: 0 },
					lastSeenEpochs: { [ownWire]: 999_999 }
				}, (e) => e?.type === 'resumed')
				expect(envelopes(outsider.frames.slice(preResumeAt)).filter((e) => e?.topic === `__replay:${ownWire}` && e.event !== 'denied')).toEqual([])

				// The app gate: the own log streams (granting ownWire), another org's
				// and a log of no org are refused, and so are writes into them.
				const ownLog = await callRpc(outsider.ws, 'demos/denials/auditLog', ['acme'], { stream: true })
				expect(JSON.stringify(ownLog)).toContain(own[0])
				for (const slug of ['globex', 'initech']) {
					await expect(callRpc(outsider.ws, 'demos/denials/auditLog', [slug], { stream: true }), slug).rejects.toMatchObject({ code: 'FORBIDDEN' })
					await expect(callRpc(outsider.ws, 'demos/denials/appendEntry', [slug, 'not mine']), slug).rejects.toMatchObject({ code: 'FORBIDDEN' })
				}

				// Positive control after grant plus wire denials on foreign and nested topics.
				expect((await subscribe(ownWire, 'own')).type).toBe('subscribed')
				expect((await subscribe(foreignWire, 'foreign')).type).toBe('subscribe-denied')
				expect((await subscribe(`@t/${otherTenant(tenant)}/audit:globex`, 'other-tenant')).type).toBe('subscribe-denied')
				expect((await subscribe(`@t/${tenant ?? 'acme'}/@t/globex/audit:globex`, 'nested')).type).toBe('subscribe-denied')

				// Resume after grant: both logs are named with an epoch neither has,
				// so a granted topic reaches the replay hook and answers `rehydrate`
				// before `resumed` while the foreign log stays closed.
				const resumedAt = outsider.frames.length
				await control(outsider, {
					type: 'resume',
					sessionId: crypto.randomUUID(),
					lastSeenSeqs: { [ownWire]: 0, [foreignWire]: 0 },
					lastSeenEpochs: { [ownWire]: 999_999, [foreignWire]: 999_999 }
				}, (e) => e?.type === 'resumed')
				const resumed = envelopes(outsider.frames.slice(resumedAt))
				expect(resumed.some((e) => e?.topic === `__replay:${ownWire}` && e.event === 'rehydrate')).toBe(true)
				expect(resumed.filter((e) => e?.topic === `__replay:${foreignWire}` && e.event !== 'denied')).toEqual([])

				// Live delivery: the other org's write goes first, the outsider's own
				// write second; once the second has been delivered on the own log's
				// topic, the first would have been too.
				await callRpc(writer.ws, 'demos/denials/appendEntry', ['globex', foreign[1]])
				await callRpc(outsider.ws, 'demos/denials/appendEntry', ['acme', own[1]])
				await expect.poll(() => delivered(outsider, ownWire, 'created', (data) => data?.action === own[1]), { timeout: 10_000 }).toBe(true)
				for (const marker of foreign) expect(outsider.frames.filter((raw) => raw.includes(marker))).toEqual([])
			} finally {
				for (const ws of sockets) ws.terminate()
			}
		})
	}

	for (const tenant of [null, 'acme', 'globex']) {
		test(`the members-only room refuses reads, presence and writes ${label(tenant)}`, async ({ playwright, baseURL }) => {
			const sockets = []
			try {
				const lobby = await connect(baseURL, await visitor(playwright, baseURL, { org: 'acme', tenant }), sockets)
				// Use a separate source in the local harness so the open-room
				// control can create a room after the chat suite fills its source.
				const guestSource = process.env.LOCAL_E2E === '1' ? { localAddress: '127.0.0.2' } : undefined
				const guest = await connect(baseURL, await visitor(playwright, baseURL, { org: 'acme', tenant }), sockets, guestSource)
				await callRpc(lobby.ws, 'demos/chat/chat/__rooms', [], { stream: true })

				// The app gate refuses the room's data, presence and a post into it.
				await expect(callRpc(guest.ws, 'demos/chat/chat/__data', ['private'], { stream: true })).rejects.toMatchObject({ code: 'FORBIDDEN' })
				await expect(callRpc(guest.ws, 'demos/chat/chat/__presence', ['private'], { stream: true })).rejects.toMatchObject({ code: 'FORBIDDEN' })
				await expect(callRpc(guest.ws, 'demos/chat/sendMessage', ['private', `members-only-${crypto.randomUUID()}`])).rejects.toMatchObject({ code: 'FORBIDDEN' })

				// Strict grant check discriminator for chat: the app gate allows an
				// open room, so before calling __data only strict mode refuses raw
				// subscribe; after __data grants the room, the same subscribe passes.
				const open = `e2e-gates-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
				const openWire = wireTopic(tenant, `demos:chat:${open}`)
				const sentinel = `open-room-${crypto.randomUUID()}`
				const raw = (topic, ref) => control(guest, { type: 'subscribe', topic, ref }, (e) => e?.ref === ref && (e.type === 'subscribed' || e.type === 'subscribe-denied'))
				expect((await raw(openWire, 'open-before-grant')).type).toBe('subscribe-denied')

				await callRpc(guest.ws, 'demos/chat/chat/__data', [open], { stream: true })
				await callRpc(guest.ws, 'demos/chat/chat/__presence', [open], { stream: true })
				expect((await raw(openWire, 'open')).type).toBe('subscribed')
				expect((await raw(wireTopic(tenant, 'demos:chat:private'), 'private')).type).toBe('subscribe-denied')
				await expect(callRpc(guest.ws, 'demos/chat/sendMessage', [open, sentinel])).resolves.toMatchObject({ text: sentinel })

				// The post is delivered on the room's topic, and the lobby sees the
				// guest arrive there: a room the guest had entered before would have
				// been announced first.
				await expect.poll(() => delivered(guest, openWire, 'created', (data) => data?.text === sentinel), { timeout: 10_000 }).toBe(true)
				await expect.poll(() => envelopes(lobby.frames).some((e) => e?.topic !== '__rpc' && JSON.stringify(e?.data ?? null).includes(`demos:chat:${open}`)), { timeout: 10_000 }).toBe(true)
				expect(lobby.frames.filter((frame) => frame.includes('demos:chat:private'))).toEqual([])
			} finally {
				for (const ws of sockets) ws.terminate()
			}
		})
	}
})
