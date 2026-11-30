import { test, expect } from '@playwright/test'
import { callRpc } from './ws-rpc.js'
import { connect, control, envelopes, visitor } from './visitor-sockets.js'

// The app's topic gates (the org audit logs and the members-only chat room)
// driven over raw sockets, the way a client that skips the UI would.
//
// Two layers answer here. Stream RPCs run the app gate (topicDenial, inside
// the subscribe hooks realtime() returns) before any loader: the FORBIDDEN
// answers to auditLog, __data and __presence come from it. Raw subscribe
// frames and resume first meet the adapter's strict grant check, which
// realtime arms: a topic the socket was never granted is refused there before
// the app gate runs. Those lines pin that the strict check stays on for these
// topics and admits a granted one; the app gate's own refusals of the same
// topic forms are pinned in test/unit/subscribe-gates.test.js.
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

				// The app gate: the own log streams, another org's and a log of no
				// org are refused, and so are writes into them.
				const ownLog = await callRpc(outsider.ws, 'demos/denials/auditLog', ['acme'], { stream: true })
				expect(JSON.stringify(ownLog)).toContain(own[0])
				for (const slug of ['globex', 'initech']) {
					await expect(callRpc(outsider.ws, 'demos/denials/auditLog', [slug], { stream: true }), slug).rejects.toMatchObject({ code: 'FORBIDDEN' })
					await expect(callRpc(outsider.ws, 'demos/denials/appendEntry', [slug, 'not mine']), slug).rejects.toMatchObject({ code: 'FORBIDDEN' })
				}

				// The strict grant check: the granted log is admitted, the rest refused.
				const subscribe = (topic, ref) => control(outsider, { type: 'subscribe', topic, ref }, (e) => e?.ref === ref && (e.type === 'subscribed' || e.type === 'subscribe-denied'))
				expect((await subscribe(wireTopic(tenant, 'audit:acme'), 'own')).type).toBe('subscribed')
				expect((await subscribe(wireTopic(tenant, 'audit:globex'), 'foreign')).type).toBe('subscribe-denied')
				expect((await subscribe(`@t/${otherTenant(tenant)}/audit:globex`, 'other-tenant')).type).toBe('subscribe-denied')
				expect((await subscribe(`@t/${tenant ?? 'acme'}/@t/globex/audit:globex`, 'nested')).type).toBe('subscribe-denied')

				// Resume, also behind the grant check: both logs are named with an
				// epoch neither has, so a topic that reaches the replay hook answers
				// `rehydrate` before `resumed`.
				const ownWire = wireTopic(tenant, 'audit:acme')
				const foreignWire = wireTopic(tenant, 'audit:globex')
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
				const guest = await connect(baseURL, await visitor(playwright, baseURL, { org: 'acme', tenant }), sockets)
				await callRpc(lobby.ws, 'demos/chat/chat/__rooms', [], { stream: true })

				// The app gate refuses the room's data, presence and a post into it.
				await expect(callRpc(guest.ws, 'demos/chat/chat/__data', ['private'], { stream: true })).rejects.toMatchObject({ code: 'FORBIDDEN' })
				await expect(callRpc(guest.ws, 'demos/chat/chat/__presence', ['private'], { stream: true })).rejects.toMatchObject({ code: 'FORBIDDEN' })
				await expect(callRpc(guest.ws, 'demos/chat/sendMessage', ['private', `members-only-${crypto.randomUUID()}`])).rejects.toMatchObject({ code: 'FORBIDDEN' })

				// An open room takes the same three calls, and the strict grant check
				// admits a raw subscribe to it on this socket while refusing the room.
				const open = `e2e-gates-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
				const openWire = wireTopic(tenant, `demos:chat:${open}`)
				const sentinel = `open-room-${crypto.randomUUID()}`
				await callRpc(guest.ws, 'demos/chat/chat/__data', [open], { stream: true })
				await callRpc(guest.ws, 'demos/chat/chat/__presence', [open], { stream: true })
				const raw = (topic, ref) => control(guest, { type: 'subscribe', topic, ref }, (e) => e?.ref === ref && (e.type === 'subscribed' || e.type === 'subscribe-denied'))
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
