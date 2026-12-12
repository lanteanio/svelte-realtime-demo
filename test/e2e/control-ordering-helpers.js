import { test, expect } from '@playwright/test'
import { waitForWS } from './helpers.js'

const CASES = [
	{ name: 'topk speed', path: '/demos/topk', topic: 'demos:topk:control:speed', field: 'speed', input: 'speed-input', initial: 7, older: 11, newer: 29, reset: 5 },
	{ name: 'topk bias', path: '/demos/topk', topic: 'demos:topk:control:bias', field: 'bias', initial: 'hot', older: 'monopoly', newer: 'uniform', reset: 'uniform' },
	{ name: 'news speed', path: '/demos/news', topic: 'demos:news:control', field: 'speed', input: 'news-speed-input', initial: 7, older: 11, newer: 29, reset: 5 }
]

export function controlOrderingTests({ cluster = false } = {}) {
	for (const item of CASES) {
		test(item.name + ' keeps the newer write when same-frame publishes arrive backwards', async ({ browser, baseURL }) => {
			test.setTimeout(90_000)
			const originA = baseURL
			const originB = cluster ? process.env.INSTANCE_B : baseURL
			const contexts = []
			let a
			const act = async (page, value) => {
				if (item.input) await page.getByTestId(item.input).fill(String(value), { timeout: 8000 })
				else await page.getByTestId('bias-' + value).click({ timeout: 8000 })
			}
			const check = async (page, value) => {
				if (item.input) await expect(page.getByTestId(item.input)).toHaveValue(String(value), { timeout: 10000 })
				else await expect(page.getByTestId('bias-' + value)).toHaveClass(/btn-primary/, { timeout: 10000 })
			}
			try {
				for (const origin of [originA, originB, originB]) contexts.push(await browser.newContext({ baseURL: origin }))
				a = await contexts[0].newPage()
				const b = await contexts[1].newPage()
				const w = await contexts[2].newPage()
				// Reorder only the two actual control events in the observer browser.
				// Proxying every unrelated firehose event through the test runner
				// can stall Chromium teardown after the ordering checks have passed.
				await w.addInitScript(({ topic, field, older, newer }) => {
					const state = window.__controlOrder = { armed: false, held: false, delivered: false }
					const NativeSocket = window.WebSocket
					window.WebSocket = class extends NativeSocket {
						constructor(...args) {
							super(...args)
							let pending
							this.addEventListener('message', evt => {
								if (!evt.isTrusted || !state.armed || state.delivered || typeof evt.data !== 'string') return
								let frame
								try { frame = JSON.parse(evt.data) } catch { return }
								// A batch may name its items' shared topic and event once, on itself.
								const events = frame?.type === 'batch' && Array.isArray(frame.events)
									? frame.events.map(e => ({ topic: frame.topic, event: frame.event, ...e }))
									: [frame]
								if (!Array.isArray(events) || !events.some(e => e?.topic === topic && [older, newer].includes(e.data?.[field]))) return
								const deliver = []
								for (const e of events) {
									if (!pending && !state.delivered && e?.topic === topic && e.data?.[field] === older) {
										pending = e
										state.held = true
									} else {
										deliver.push(e)
										if (pending && e?.topic === topic && e.data?.[field] === newer) {
											deliver.push(pending)
											pending = undefined
											state.delivered = true
										}
									}
								}
								evt.stopImmediatePropagation()
								if (deliver.length) {
									this.dispatchEvent(new MessageEvent('message', {
										data: JSON.stringify({ type: 'batch', events: deliver }), origin: evt.origin
									}))
								}
							})
						}
					}
				}, item)
				for (const page of [a, b, w]) { await page.goto(item.path); await waitForWS(page) }
				await act(a, item.initial)
				await check(w, item.initial)
				await check(b, item.initial)
				await w.evaluate(() => { window.__controlOrder.armed = true })
				await act(a, item.older)
				await expect.poll(() => w.evaluate(() => window.__controlOrder.held), { timeout: 10000 }).toBe(true)
				await act(b, item.newer)
				await expect.poll(() => w.evaluate(() => window.__controlOrder.delivered), { timeout: 10000 }).toBe(true)
				await w.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
				await check(w, item.newer)
				await check(a, item.newer)
				await check(b, item.newer)
				await w.reload()
				await waitForWS(w)
				await check(w, item.newer)
			} finally {
				if (a && !a.isClosed()) await act(a, item.reset).catch(() => {})
				await Promise.all(contexts.map((context) => context.close()))
			}
		})
	}
}
