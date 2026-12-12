/**
 * Shared helpers for E2E tests
 */

import { expect } from '@playwright/test';
import { applyWireFrame, createWireRecord, formatWire } from './wire-report.js';

export { formatWire } from './wire-report.js';

/**
 * @typedef {{ at: number, state: string }} ConnectionState
 * @typedef {{ at: number, url: string, opened?: number, errored?: number,
 * closed?: number, code?: number, reason?: string, wasClean?: boolean }} ConnectionSocket
 * @typedef {{ t0: number, routed: boolean, states: ConnectionState[],
 * sockets: ConnectionSocket[], timer?: ReturnType<typeof setInterval>, rearm?: () => void }} ConnectionProbe
 * @typedef {Window & typeof globalThis & { __wsProbe?: ConnectionProbe }} ProbeWindow
 */

/** How long a page gets to show a connected socket before the wait fails. */
export const WS_CONNECT_TIMEOUT = 15000;

/** Above this, a connect is logged as a near miss even though it passed. */
export const WS_SLOW_CONNECT = 2000;

/**
 * How many times a wait re-loads a page it has PROVEN never hydrated.
 *
 * One. The fault this recovers from is a host-level transient in the loopback
 * path - measured firing at 2.6% ephemeral-port use, on a freshly started
 * browser, so neither port exhaustion nor accumulated browser state explains
 * it, and nothing in this repo can remove it. A single reload clears a
 * transient; a second would only be papering over something persistent, which
 * is a finding rather than something to retry past.
 */
export const WS_HYDRATE_RELOADS = 1;

/**
 * Installed into the page at the start of every connection wait.
 *
 * Records two things a bare selector timeout cannot distinguish:
 *
 * - the connection-status timeline, sampled rather than observed, because the
 *   navbar swaps the whole icon element between Wifi and WifiOff across a
 *   status change and a MutationObserver bound to the old node would go deaf
 *   at exactly the transition we care about;
 * - every WebSocket the page opens, and how each one ended. The adapter builds
 *   its socket with a bare `new WebSocket(...)` global lookup per attempt
 *   (svelte-adapter-uws/src/client.js:1390), so wrapping the constructor after
 *   load still captures all subsequent attempts.
 *
 * Together these separate "the server never accepted the socket" from "the
 * client was parked in its own reconnect backoff". Those look identical in a
 * timeout screenshot and have opposite fixes.
 */
function installConnectionProbe() {
	const probeWindow = /** @type {ProbeWindow} */ (window);
	// Re-arm rather than bail out. Every wait ends by stopping the sampler, but
	// the probe object stays on the page, so a second wait on the same page - a
	// reconnect test, a repeated navigation - used to get the FIRST wait's
	// timeline with every timestamp measured from a t0 that could be minutes in
	// the past, and no samples at all after the first cleanup. Resetting the
	// same object rather than building a new one keeps the single WebSocket
	// wrapper installed: wrapping again per wait would nest the constructors,
	// and each nested layer would record into whichever probe it had closed
	// over instead of the live one.
	if (probeWindow.__wsProbe) {
		probeWindow.__wsProbe.rearm();
		return;
	}
	// Whether something had ALREADY replaced the constructor before this probe
	// did. Playwright installs `class WebSocket extends WebSocketMock` when a
	// spec routes the socket, and under that the frames observable from outside
	// the page belong to the relay rather than to the page. Read once here,
	// before the wrapper below makes the two indistinguishable.
	const routed = !String(window.WebSocket).includes('[native code]');
	/** @type {ConnectionProbe} */
	const probe = { t0: performance.now(), routed, states: [], sockets: [] };
	probeWindow.__wsProbe = probe;
	const since = () => Math.round(performance.now() - probe.t0);

	const readState = () => {
		const control = document.querySelector('[aria-label^="Connection status"]');
		if (!control) return 'no-indicator';
		const tone = (control.querySelector('svg')?.getAttribute('class') ?? '').match(/text-(success|warning|error)/);
		const label = (control.getAttribute('aria-label') ?? '').replace('Connection status: ', '');
		return `${label} (${tone ? tone[0] : 'no-tone'})`;
	};
	const sample = () => {
		const state = readState();
		if (probe.states[probe.states.length - 1]?.state !== state) probe.states.push({ at: since(), state });
	};
	probe.rearm = () => {
		if (probe.timer) clearInterval(probe.timer);
		probe.t0 = performance.now();
		probe.states = [];
		probe.sockets = [];
		sample();
		probe.timer = setInterval(sample, 100);
	};
	probe.rearm();

	const Native = window.WebSocket;
	const Wrapped = function (url, protocols) {
		const socket = protocols === undefined ? new Native(url) : new Native(url, protocols);
		const entry = { at: since(), url: String(url) };
		probe.sockets.push(entry);
		socket.addEventListener('open', () => { entry.opened = since(); });
		socket.addEventListener('error', () => { entry.errored = since(); });
		socket.addEventListener('close', (event) => {
			entry.closed = since();
			entry.code = event.code;
			entry.reason = event.reason;
			entry.wasClean = event.wasClean;
		});
		return socket;
	};
	// The adapter reads WebSocket.CONNECTING/OPEN off the global to decide
	// whether a connect is already in flight, so the wrapper has to carry the
	// readyState constants or every attempt would look idle and re-enter.
	Wrapped.prototype = Native.prototype;
	Object.assign(Wrapped, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
	// Construction returns a native socket; its prototype and static constants
	// are installed above, completing the constructor shape.
	window.WebSocket = /** @type {typeof WebSocket} */ (/** @type {unknown} */ (Wrapped));
}

/**
 * The one request whose failure cannot mean anything else: the entry bundle the
 * document loads to start SvelteKit at all. Shared by the proof below and the
 * delivery record above it, because a proof and an inference that disagreed
 * about which asset they were talking about would be worse than either alone.
 */
const ENTRY_CHUNK = /\/_app\/immutable\/entry\/[^/]+\.js($|\?)/;

/** Fault records belong to a page and outlive the wait that installed them. */
const faultRecords = new WeakMap();

/**
 * Watch the faults a page cannot report about itself.
 *
 * The in-page probe can only describe a page whose JavaScript is running. When
 * the client bundle never loads there is nothing in the page to ask, and the
 * evidence lives entirely on the Playwright side: a failed request for an
 * `/_app/immutable/` asset, and the module-import error the browser raises
 * afterwards. That pair is what a hydration failure looks like from outside,
 * and without capturing it a wait can only report the symptom - a socket that
 * never appeared - about a page that never got as far as opening one.
 */
function watchPageFaults(page) {
	const existing = faultRecords.get(page);
	if (existing) return existing;
	// `sawNavigation` is this record's account of its own reach, and it is what
	// stops a late arming from being read as a finding. Playwright reports
	// request and response events only for traffic that flows after the listener
	// exists, and the ordinary gate site navigates BEFORE it waits - `page.goto`
	// resolves on load, by which point the entry chunk has already been
	// requested and answered. A record armed at that point sees no chunk traffic
	// at all, which is indistinguishable from a document that never asked for a
	// client unless the record says which case it is in.
	const faults = { requests: [], errors: [], entryChunks: [], sawNavigation: false };
	// Retain both successful and failed entry responses. One delivered entry
	// does not prove that every module required to start the client arrived.
	const onResponse = (response) => {
		if (!ENTRY_CHUNK.test(response.url())) return;
		faults.entryChunks.push({ url: response.url(), status: response.status(), ok: response.ok() });
	};
	const onRequestFailed = (request) => {
		faults.requests.push({
			url: request.url(),
			type: request.resourceType(),
			failure: request.failure()?.errorText ?? 'unknown failure'
		});
	};
	const onPageError = (error) => faults.errors.push(error.message);
	// A new document is a new subject. Clearing here keeps the record scoped to
	// the page currently under test rather than accumulating a previous one's
	// failures, and it is also the moment this record becomes able to speak
	// fully: the entry chunk is requested after the document commits, so a
	// record present at commit sees all of it.
	const onNavigated = (frame) => {
		if (frame !== page.mainFrame()) return;
		faults.requests.length = 0;
		faults.errors.length = 0;
		faults.entryChunks.length = 0;
		faults.sawNavigation = true;
	};
	page.on('framenavigated', onNavigated);
	page.on('response', onResponse);
	page.on('requestfailed', onRequestFailed);
	page.on('pageerror', onPageError);
	faultRecords.set(page, faults);
	return faults;
}

/**
 * WCAG contrast arithmetic over computed-style colour strings, shared by the
 * specs that assert what actually reaches the screen rather than which class
 * was applied. `channelsOf` parses the numeric channels out of an rgb()/
 * rgba() computed value; luminance and ratio follow the WCAG 2.x formulae.
 */
function channelsOf(value) {
	return (String(value).match(/[\d.]+/g) ?? []).map(Number);
}

/** The alpha channel of a computed colour, 1 where none is present. */
export function alphaOfComputed(value) {
	const parts = channelsOf(value);
	return parts.length > 3 ? parts[3] : 1;
}

export function luminanceOfComputed(value) {
	// The browser serializes a computed colour in the space it was authored
	// in: identity hexes come back as rgb(), the theme palette comes back as
	// oklch() because that is what the design tokens are. Reading oklch
	// channels as if they were rgb bytes produces a confidently wrong ratio,
	// so the two spaces get their own paths to the same WCAG relative
	// luminance - which is a dot product over LINEAR sRGB, reached via gamma
	// expansion for rgb() and via the OKLab matrices for oklch().
	const str = String(value);
	if (str.startsWith('oklch')) {
		const [L = 0, C = 0, H = 0] = channelsOf(str);
		const hRad = (H * Math.PI) / 180;
		const a = C * Math.cos(hRad);
		const b = C * Math.sin(hRad);
		const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
		const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
		const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
		const rLin = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
		const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
		const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
		const clamp = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
		return 0.2126 * clamp(rLin) + 0.7152 * clamp(gLin) + 0.0722 * clamp(bLin);
	}
	const [r = 0, g = 0, b = 0] = channelsOf(str);
	const channel = (byte) => {
		const s = byte / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

// For text on solid surfaces, composite CSS colours and translucent
// backgrounds in the browser so daisyUI's colour space and alpha count.
export async function expectReadableText(locator) {
	await expect(locator).toBeVisible();
	const { foreground, background, opacity } = await locator.evaluate(el => {
		const canvas = document.createElement('canvas');
		canvas.width = 2;
		canvas.height = 1;
		const ctx = canvas.getContext('2d');
		const layers = [];
		let opacity = 1;
		for (let node = el; node; node = node.parentElement) {
			const style = getComputedStyle(node);
			layers.push(style.backgroundColor);
			opacity *= Number(style.opacity);
		}
		for (const color of ['white', ...layers.reverse()]) {
			ctx.fillStyle = color;
			ctx.fillRect(0, 0, 2, 1);
		}
		ctx.fillStyle = getComputedStyle(el).color;
		ctx.fillRect(0, 0, 1, 1);
		const pixels = ctx.getImageData(0, 0, 2, 1).data;
		const rgb = offset => 'rgb(' + pixels.slice(offset, offset + 3).join(', ') + ')';
		return { foreground: rgb(0), background: rgb(4), opacity };
	});
	expect(opacity, String(locator)).toBe(1);
	expect(contrastOfComputed(foreground, background), String(locator) + ' ' + foreground + ' on ' + background)
		.toBeGreaterThanOrEqual(4.5);
}

export function contrastOfComputed(a, b) {
	const la = luminanceOfComputed(a);
	const lb = luminanceOfComputed(b);
	const [hi, lo] = la > lb ? [la, lb] : [lb, la];
	return (hi + 0.05) / (lo + 0.05);
}

/**
 * Read the evidence the current document keeps about itself, for the record
 * that arrived too late to have watched the load.
 *
 * Playwright reports traffic only from the moment a listener exists, and the
 * ordinary gate site navigates before it waits - so the Playwright-side record
 * is structurally blind there. The document is not: its resource timeline is
 * per-document, written by the browser regardless of who is watching, and its
 * markup says whether a client was ever referenced at all. Neither depends on
 * when the observer arrived, which is exactly the property the late-armed
 * record lacks.
 *
 * Returns null when the page cannot be asked - this runs only while a failure
 * is already being reported, and a reporter that throws while reporting
 * replaces the evidence with a stack trace about itself.
 */
async function harvestDocumentEvidence(page) {
	try {
		return await page.evaluate((entryPattern) => {
			const entryChunk = new RegExp(entryPattern);
			const entries = /** @type {PerformanceResourceTiming[]} */ (performance.getEntriesByType('resource'))
				.filter((entry) => entryChunk.test(entry.name))
				.map((entry) => ({
					url: entry.name,
					// 0 is Chromium's value for a fetch that never got a response;
					// null means the browser does not expose responseStatus at all.
					status: typeof entry.responseStatus === 'number' ? entry.responseStatus : null,
					transfer: entry.transferSize,
					body: entry.decodedBodySize
				}));
			// MEASURED on this app's served document: the client is started by an
			// INLINE bootstrap script whose text imports the entry chunk - there
			// is no script[src] and no modulepreload link to find. All three
			// reference shapes are counted so a preload-strategy change cannot
			// silently turn every clientless-document verdict into a hedge.
			const external = [.../** @type {NodeListOf<Element & { src?: string, href?: string }>} */ (document.querySelectorAll('script[src], link[rel="modulepreload"]'))]
				.map((el) => el.src ?? el.href)
				.filter((url) => typeof url === 'string' && url.includes('/_app/')).length;
			const inline = [...document.querySelectorAll('script:not([src])')]
				.filter((el) => (el.textContent ?? '').includes('/_app/immutable/')).length;
			return { entries, clientRefs: external + inline };
		}, ENTRY_CHUNK.source);
	} catch {
		return null;
	}
}

/** A timeline entry that carried the chunk. Cache hits transfer 0 bytes but
 * decode plenty and report their status, so status is the primary signal and
 * body size only stands in where a browser reports no status at all. */
function timelineDelivered(entry) {
	if (entry.status !== null) return entry.status >= 200 && entry.status < 400;
	return entry.body > 0;
}

/** A timeline entry that provably did not deliver: an error status, or a fetch
 * that moved no bytes and reported none. */
function timelineFailed(entry) {
	if (entry.status !== null) return entry.status === 0 || entry.status >= 400;
	return entry.transfer === 0 && entry.body === 0;
}

/**
 * The three-way reading for a record that was armed after the navigation,
 * sourced from the document instead of from traffic the record never saw.
 * Falls back to the honest UNKNOWN only where the document's evidence is
 * itself missing or unreadable.
 */
function diagnoseFromDocument(dom) {
	const lateArmed = 'this record was armed after the page had already navigated, so it saw none of the traffic for the current document';
	if (!dom) {
		return `PAGE LIKELY NEVER HYDRATED: no app socket was constructed and the status never left its server-rendered value. Whether a client was ever requested is UNKNOWN here - ${lateArmed}, and the document's own evidence could not be read. Arm it before the navigation to tell a bundle that never arrived from one that arrived and did nothing.`;
	}
	const failed = dom.entries.find(timelineFailed);
	if (failed) {
		const status = failed.status === null ? 'no readable status' : `status ${failed.status}`;
		return `ENTRY CHUNK FETCH FAILED: the document's own resource timeline shows the entry chunk was requested and never delivered (${status}, ${failed.transfer} bytes transferred, ${failed.url}). That is a delivery fault. It is read from the page's timeline rather than observed directly, so it does not gate the recovery reload - only a failure this record saw itself may spend that budget.`;
	}
	const delivered = dom.entries.find(timelineDelivered);
	if (delivered) {
		const status = delivered.status === null ? `${delivered.body} bytes decoded` : `status ${delivered.status}`;
		return `ENTRY CHUNK DELIVERED, CLIENT SILENT: the document's own resource timeline shows an entry chunk arrived (${status}, ${delivered.url}) and no app socket was constructed. Delivery of the complete client is not established: other required modules may still have failed or never been requested. The timeline is per-document and written by the browser itself, so it does not depend on when this record arrived.`;
	}
	if (dom.entries.length === 0 && dom.clientRefs === 0) {
		return 'BUNDLE NEVER REQUESTED: the current document references no client at all - no /_app/ script, no modulepreload, and no inline bootstrap naming /_app/immutable/ - and its resource timeline holds no entry chunk fetch. That is a fault in what was served, not in the network under it. Read from the document itself, which does not depend on when this record arrived.';
	}
	return `PAGE LIKELY NEVER HYDRATED: no app socket was constructed and the status never left its server-rendered value. The document references a client (${dom.clientRefs} /_app/ reference(s)) but its resource timeline holds no legible entry chunk fetch, so whether one was ever made is UNKNOWN here - ${lateArmed}.`;
}

/**
 * An aborted request is the page or the test cancelling it - a navigation away,
 * a fetch a spec deliberately interrupts - and never the host running out of
 * anything. `/demos/denials` alone produces three per run. Counting those as
 * evidence would fill the diagnostic channel with normal behaviour, which is
 * the same way a gate with a false-failure rate trains people to ignore it.
 */
function isDeliberateAbort(fault) {
	return fault.failure === 'net::ERR_ABORTED';
}

/**
 * DIRECT evidence that the client bundle never loaded, as a reason string.
 *
 * Kept separate from the inferred reading below because this is the predicate
 * the retry is gated on, and only proof may gate a retry. A failed script
 * request is a fact about the network; "no socket appeared and the status never
 * moved" is a deduction that a genuinely broken connection satisfies just as
 * well, and retrying on that would be the timeout bump wearing a disguise.
 */
function provenHydrationFailure(faults) {
	// The ENTRY chunks only, and never an abort. Three exclusions, each of which
	// would otherwise let a live page be reloaded out from under a running test:
	//
	// - Any `script`. A page that is already hydrated can lose an unrelated or
	//   lazily-injected script and carry on; that is a fact about one request,
	//   not proof the client never booted.
	// - Any `/_app/**.js`. A route chunk failing does stop THAT route hydrating,
	//   but the browser raises "failed to fetch dynamically imported module" when
	//   it does, and the error branch below already catches it with proof.
	// - A stylesheet under /_app/, which does not stop the client booting.
	//
	// What is left is the one request whose failure cannot mean anything else:
	// the entry bundle the document loads to start SvelteKit at all. This is
	// what keeps the reload gated on proof rather than on a symptom, and the
	// reload's safety argument depends on that exactness - a page whose bundle
	// never ran has no client state to lose, but a live one does.
	const assetFailures = faults.requests.filter((r) => !isDeliberateAbort(r) && ENTRY_CHUNK.test(r.url));
	if (assetFailures.length) return `${assetFailures[0].failure} loading ${assetFailures[0].url}`;
	const importErrors = faults.errors.filter((m) => /dynamically imported module|module script failed/i.test(m));
	if (importErrors.length) return importErrors[0];
	return null;
}

/**
 * Name a hydration failure outright instead of leaving it to be inferred.
 *
 * Returns null when the evidence does not support the call - a wait that failed
 * for some other reason must not be mislabelled, since 'the page never booted'
 * and 'the page booted and could not connect' have opposite fixes.
 */
function diagnoseHydration(probe, faults, dom) {
	const proven = provenHydrationFailure(faults);
	if (proven) return `PAGE NEVER HYDRATED: ${proven}`;
	// No direct evidence, so fall back to the shape a dead bundle leaves behind:
	// the client constructs its socket as soon as it boots, and the navbar only
	// moves off the server-rendered status once a store updates. Neither
	// happening means nothing ran. Hedged deliberately - this one is inferred.
	const appSockets = (probe?.sockets ?? []).filter((s) => isAppSocketUrl(s.url));
	if (probe && appSockets.length === 0 && probe.states.length <= 1) {
		// Same symptom, three different faults, and the recovery reload only
		// addresses one of them. Which is why this stops at what the requests
		// prove and does not promote any of it to the proven wording above.
		const chunks = faults?.entryChunks ?? [];
		const failed = chunks.find((chunk) => chunk.status === 0 || chunk.status >= 400);
		if (failed) {
			return `ENTRY CHUNK FETCH FAILED: the entry chunk answered ${failed.status} (${failed.url}) and no app socket was constructed. A delivered sibling does not make this failed entry available. The HTTP response alone does not gate the recovery reload.`;
		}
		const delivered = chunks.filter((c) => c.ok);
		if (delivered.length) {
			return `ENTRY CHUNK DELIVERED, CLIENT SILENT: an entry chunk arrived (${delivered[0].status} ${delivered[0].url}) and no app socket was constructed. Delivery of the complete client is not established: other required modules may still have failed or never been requested.`;
		}
		if (chunks.length === 0 && !faults?.sawNavigation) {
			// The record is structurally blind here - it was armed after the
			// navigation - but the document is not. Its own resource timeline and
			// markup carry the three-way answer this branch used to shrug at, so
			// the ordinary gate site names an owner instead of the observer's
			// blindness. Only where that evidence is itself unreadable does the
			// hedged UNKNOWN remain.
			return diagnoseFromDocument(dom);
		}
		if (chunks.length === 0) {
			return 'BUNDLE NEVER REQUESTED: no entry chunk request was seen at all, so the document never reached the point of loading the client. That is a fault in what was served, not in the network under it.';
		}
		// Defensive on purpose. This runs only when something is already broken,
		// and a reporter that throws while reporting replaces the evidence with a
		// stack trace about itself - the failure mode a mutation of the branch
		// above produced, and the one this code exists to prevent.
		return `PAGE LIKELY NEVER HYDRATED: the entry chunk answered ${chunks[0]?.status ?? 'nothing legible'}, no app socket was constructed, and the status never left its server-rendered value.`;
	}
	return null;
}

/** Render the probe's findings for a failure message. */
function formatConnectionProbe(probe, faults, dom) {
	if (!probe) return 'probe did not install';
	const states = probe.states.map((s) => `${s.at}ms ${s.state}`).join(' -> ') || '(none captured)';
	const sockets = probe.sockets.length
		? probe.sockets.map((s, i) => {
			const ended = s.closed === undefined
				? (s.errored === undefined ? 'still pending' : `errored at ${s.errored}ms, never closed`)
				: `closed at ${s.closed}ms code=${s.code} clean=${s.wasClean}${s.reason ? ` reason=${s.reason}` : ''}`;
			// The URL is load-bearing, not decoration. In dev the page also holds
			// Vite's HMR socket (ws://host/?token=...), which opens immediately
			// and never closes. Without the URL that socket is indistinguishable
			// from the app's own socket (path /ws) having opened, and those two
			// readings point at completely different faults: an app that never
			// connected versus an app whose connection was ignored.
			return `  #${i + 1} ${s.url}\n      attempt at ${s.at}ms, ${s.opened === undefined ? 'never reached open' : `open at ${s.opened}ms`}, ${ended}`;
		}).join('\n')
		: '  (no WebSocket constructed during the wait)';
	const sections = [`status timeline: ${states}`, `socket attempts:\n${sockets}`];
	if (faults?.requests.length) {
		sections.push(`failed requests:\n${faults.requests.map((r) => `  ${r.failure} ${r.type} ${r.url}`).join('\n')}`);
	}
	if (faults?.errors.length) {
		sections.push(`page errors:\n${faults.errors.map((m) => `  ${m}`).join('\n')}`);
	}
	const verdict = faults ? diagnoseHydration(probe, faults, dom) : null;
	if (verdict) sections.unshift(verdict);
	return sections.join('\n');
}

/**
 * Wait for the WebSocket to be connected (green wifi icon visible).
 *
 * A timeout here means the client genuinely held a non-open socket for the
 * whole budget, since the navbar only paints `.text-success` for the 'open'
 * and 'suspended' states. That makes the wait an honest signal but a useless
 * report, so a failure is enriched with the connection probe above.
 *
 * Returns the probe snapshot for THIS wait, which is also what lets a test
 * prove the probe re-armed rather than replaying an earlier wait's timeline.
 *
 * A page that provably never loaded its client bundle is reloaded once and
 * waited for again - see `WS_HYDRATE_RELOADS` for why that is a recovery and
 * not a way of making a real failure quiet.
 */
export async function waitForWS(page, timeout = WS_CONNECT_TIMEOUT) {
	// ONE watcher for the whole call, not one per attempt. The reload happens
	// BETWEEN attempts, and a dead bundle's failed requests fire during it - so
	// a per-attempt watcher sees an empty fault list on the retry and the final
	// report degrades from naming the asset to merely inferring a dead page.
	// That is precisely the loss of evidence this instrumentation exists to
	// prevent, and it only shows up once a retry actually happens.
	// Arm the wire record here too, not only at the navigation sites that own
	// their own goto. This is the earliest point every existing gate already
	// shares, and the record reports its own completeness, so arming it late
	// degrades to "no evidence" rather than to a confident wrong answer.
	const wire = watchWire(page);
	const faults = watchPageFaults(page);
	for (let reloads = 0; ; reloads++) {
		const attempt = await attemptConnectionWait(page, timeout);
		// Carried across from the in-page probe, which is the only place the
		// check can be made: once the probe has wrapped the constructor, a
		// routed page and an instrumented one look alike from the outside.
		if (attempt.probe?.routed) wire.routed = true;
		// Reload only on PROOF that the client bundle never loaded, and only
		// within the budget. Two things make this a recovery rather than a
		// failure mask. It fires on a fact - a
		// failed script request - not on a bare timeout, so a genuine 15s
		// connect stall still fails as loudly as before. And a page whose
		// bundle never ran has no client-side state to lose, so reloading is
		// safe even mid-test: any state the spec established is either
		// server-side and survives, or was never created at all.
		const proven = attempt.failure && provenHydrationFailure(faults);
		if (proven && reloads < WS_HYDRATE_RELOADS) {
			console.log(`[ws-rehydrate] ${page.url()} never hydrated (${proven}); reloading, attempt ${reloads + 1} of ${WS_HYDRATE_RELOADS}`);
			// A reload that itself fails is not worth its own error path: the
			// next attempt fails the same way and reports the whole history.
			await page.reload().catch(() => {});
			continue;
		}
		// Only a failure needs the document's own evidence, and only a failure
		// can afford the evaluate: this stays off the passing path entirely.
		const dom = attempt.failure ? await harvestDocumentEvidence(page) : null;
		return finishConnectionWait(page, { ...attempt, faults, dom }, reloads);
	}
}

/** One pass of the wait: arm the probe, watch, and collect what it saw. */
async function attemptConnectionWait(page, timeout) {
	await page.evaluate(installConnectionProbe).catch(() => { /* pre-hydration; the wait still stands on its own */ });
	const started = Date.now();
	let failure = null;
	try {
		await page.locator('.text-success').first().waitFor({ state: 'visible', timeout });
	} catch (error) {
		failure = error;
	}
	const elapsed = Date.now() - started;
	// `rearm` is a function and does not survive serialisation, so hand back a
	// plain snapshot rather than the probe itself.
	const probe = await page.evaluate(() => {
		const probeWindow = /** @type {ProbeWindow} */ (window);
		const found = probeWindow.__wsProbe ?? null;
		if (found?.timer) clearInterval(found.timer);
		return found && { t0: found.t0, routed: found.routed, states: found.states, sockets: found.sockets };
	}).catch(() => null);
	return { probe, failure, elapsed };
}

/** Report the outcome of the final attempt, and throw if it failed. */
function finishConnectionWait(page, { probe, faults, failure, elapsed, dom }, reloads) {
	// Never let a recovered wait pass silently. A run's log has to show how
	// often this fired, or a rising rate of a host fault becomes invisible
	// exactly the way the original false-failure rate was.
	const after = reloads ? ` after ${reloads} rehydrate reload(s)` : '';
	if (failure) {
		failure.message = `${failure.message}\n\n--- connection probe (${elapsed}ms${after}) ---\n${formatConnectionProbe(probe, faults, dom)}`;
		// Carry the structured probe on the error too. A failure is exactly when
		// a caller most wants the socket list, and a thrown wait has no return
		// value to put it in.
		failure.probe = probe;
		failure.faults = faults;
		failure.rehydrateReloads = reloads;
		throw failure;
	}
	if (reloads) {
		console.log(`[ws-rehydrate] ${page.url()} connected in ${elapsed}ms${after}`);
	}
	// Report the slow tail, not just the outright failures. A measured 60-open
	// sample put this connect at p99 425ms against a 15000ms budget, so the
	// budget is not the thing under strain and a plain pass/fail gate throws
	// away every near miss. Anything past this threshold is a multiple of the
	// whole observed distribution and is worth a line in the run log, so one
	// clean run still produces evidence instead of only a coin flip on whether
	// the rare hard failure happened to fire.
	if (elapsed > WS_SLOW_CONNECT) {
		console.log(`[ws-slow] ${page.url()} connected after ${elapsed}ms\n${formatConnectionProbe(probe, faults)}`);
	} else if (!reloads) {
		// A wait that PASSED while a request failed underneath it is the near
		// miss that matters most here: the browser retried an asset and won,
		// which is the same resource exhaustion that loses the race when it
		// does not. A pass/fail gate discards exactly this evidence, so a run
		// with no hard failure still measures how close the host came. Skipped
		// after a rehydrate reload, which has already reported the same faults.
		const nearMisses = faults.requests.filter((r) => !isDeliberateAbort(r));
		if (nearMisses.length) {
			console.log(`[ws-fault] ${page.url()} connected in ${elapsed}ms despite:\n${nearMisses.map((r) => `  ${r.failure} ${r.type} ${r.url}`).join('\n')}`);
		}
	}
	return probe;
}

async function answerDestructiveConfirmation(locator, accept, clickOptions, {
	undoable = false, affectedState = 'shared demo state for everyone'
} = {}) {
	const page = locator.page();
	const dialogPromise = page.waitForEvent('dialog');
	// A click on a confirm-gated control cannot settle until the dialog is
	// answered, so the click can only win this race by failing outright - or by
	// there being no gate at all. Racing does two things a bare `await
	// dialogPromise` did not: a click rejection surfaces here instead of as an
	// unhandled rejection while we are still parked on the event, and a control
	// that has silently LOST its confirm gate fails loudly and immediately
	// rather than stalling until the default event timeout.
	let clickError = null;
	const clickPromise = locator.click(clickOptions).catch((err) => { clickError = err; });
	const dialog = await Promise.race([dialogPromise, clickPromise.then(() => null)]);
	if (!dialog) {
		throw clickError ?? new Error(
			'Destructive control click completed without a confirmation dialog: the confirmDestructive gate is missing.'
		);
	}
	const message = dialog.message();
	// The consequence clause is asserted in BOTH directions: a surface that
	// offers an undo must not claim the change is permanent, and the far more
	// common permanent surface must not quietly soften its wording. Checking
	// only who is affected would let either consequence drift unnoticed.
	const consequence = undoable ? 'You can undo it for a few seconds' : 'cannot be undone';
	const valid = dialog.type() === 'confirm'
		&& message.includes(affectedState)
		&& message.includes(consequence);
	if (accept) await dialog.accept();
	else await dialog.dismiss();
	await clickPromise;
	if (clickError) throw clickError;
	if (!valid) throw new Error(`Unexpected destructive confirmation: ${dialog.type()} ${message}`);
	return message;
}

/**
 * Click a destructive control and accept its confirmation.
 * Pass `{ undoable: true }` for a surface whose gate promises an undo.
 * Set `affectedState` if the dialog describes personal state.
 */
export function confirmAndClick(locator, clickOptions, options) {
	return answerDestructiveConfirmation(locator, true, clickOptions, options);
}

/** Click a destructive control and cancel its confirmation. */
export function dismissConfirmation(locator, clickOptions, options) {
	return answerDestructiveConfirmation(locator, false, clickOptions, options);
}

/**
 * Clone a context's storage state for a second context that must share the
 * SAME identity.
 *
 * `+layout.server.js` sets the identity cookie `secure: !dev`, so a prod-build
 * server - which is what the local e2e harness runs - marks it Secure even on
 * http://localhost. `storageState()` round-trips that flag verbatim, and
 * browsers refuse to send a Secure cookie over http://, so the second context
 * silently mints a FRESH session instead of inheriting the first one. Every
 * same-user assertion downstream (cross-tab push, one-identity-counts-once)
 * then tests the wrong thing. Strip the flag unless the target really is https.
 */
export async function sharedIdentityState(context, targetUrl = process.env.BASE_URL) {
	const state = await context.storageState();
	if (String(targetUrl ?? '').startsWith('https://')) return state;
	return { ...state, cookies: state.cookies.map((c) => ({ ...c, secure: false })) };
}

/** True only for the application's realtime socket URL, never Vite's HMR socket. */
function isAppSocketUrl(url) {
	try {
		return new URL(url).pathname === '/ws';
	} catch {
		return false;
	}
}

/** True only for the application's realtime socket, never Vite's HMR socket. */
export function isAppWebSocket(ws) {
	return isAppSocketUrl(ws.url());
}

/** Wire observation belongs to the current document, across all of its waits. */
const wireRecords = new WeakMap();

/** Frames are either JSON or a codec's binary payload; only JSON is readable here. */
function parseWireFrame(payload) {
	if (typeof payload !== 'string') return null;
	try {
		const parsed = JSON.parse(payload);
		return parsed && typeof parsed === 'object' ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * Record what a page ASKED the server for, and what came back.
 *
 * The connection probe answers "did a socket open". Once it has said yes, every
 * remaining explanation for a content wait that times out lives one layer up,
 * in the page's subscriptions - and none of that is captured anywhere, so the
 * failure arrives as a bare locator timeout that names the element and nothing
 * else. These are ordinary JSON frames that Playwright can read without
 * touching the page, which is why this watches from outside rather than
 * instrumenting the client.
 *
 * The shape below is measured off a live page, not read from the adapter:
 *
 *   out {"rpc":"demos/flash-sales/productList","id":"a1","args":[],"stream":true}
 *   out {"batch":[{"rpc":"...","id":"a2","stream":true}, ...]}
 *   in  {"topic":"__rpc","event":"a1","data":{"id":"a1","ok":true,"data":[...],"topic":"demos:flash-sales:products"}}
 *   in  {"topic":"__rpc","event":"__batch","data":{"batch":[{"id":"a2","ok":true,...}]}}
 *   in  {"topic":"demos:flash-sales:products","event":"update","data":{...}}
 *
 * A request, its answer, and the deliveries that follow are therefore three
 * distinguishable things, which is what lets a failed wait say WHICH of them
 * never happened. Those have opposite fixes: a request never sent is the client
 * never reaching its subscribe, an unanswered one is the server, and an
 * answered one means the data arrived and the page failed to render it.
 *
 * One thing this cannot see: a spec that routes its own socket. The relay a
 * route handler opens is a real socket and is what these listeners observe, so
 * a reply the handler withheld from the page is still recorded as delivered.
 * The connection probe detects the routing and the verdict says so outright,
 * rather than vouching for a page that never received the frame.
 *
 * Attaching is idempotent per page; a document navigation starts a fresh record.
 * Reconnects within that document keep unanswered requests in the same record.
 * Attach BEFORE the navigation wherever the
 * caller owns it: Playwright reports frames only for sockets opened after the
 * listener exists, so a late attach sees nothing whatsoever rather than a
 * partial history. `sockets` and `sawHandshake` are what separate that case
 * from a page which genuinely never subscribed, and every "never" this record
 * reports is qualified by them.
 */
export function watchWire(page) {
	// Both records answer the same question at different layers and both are
	// blind to whatever happened before they existed, so they are armed
	// together: every site that arms the wire before its navigation now arms
	// the fault record before it too.
	watchPageFaults(page);
	const existing = wireRecords.get(page);
	if (existing) return existing;
	const freshRecord = () => ({ ...createWireRecord(), armedAt: Date.now() });
	let current = freshRecord();
	let navigation = null;
	let navigationResponded = false;
	// Callers retain this view across goto. Socket listeners below retain their
	// own document's record, so late frames cannot alter the replacement page.
	const record = new Proxy({}, {
		get: (_, key) => current[key],
		set: (_, key, value) => { current[key] = value; return true; },
		ownKeys: () => Reflect.ownKeys(current),
		getOwnPropertyDescriptor: (_, key) => Object.getOwnPropertyDescriptor(current, key)
	});
	wireRecords.set(page, record);
	page.on('request', (request) => {
		if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
		navigation = request;
		navigationResponded = false;
	});
	page.on('framenavigated', (frame) => {
		// History/hash changes also emit this event while a document request
		// is pending. Wait for that request's response before accepting the
		// matching main-frame event, so pre-response changes keep their evidence.
		// Playwright does not identify document replacement on this event: a
		// same-URL history change after the response is still indistinguishable.
		if (frame !== page.mainFrame() || !navigation || !navigationResponded || frame.url().split('#')[0] !== navigation.url().split('#')[0]) return;
		current = freshRecord();
		navigation = null;
		navigationResponded = false;
	});
	const finishNavigation = (request) => {
		if (navigation === request) {
			navigation = null;
			navigationResponded = false;
		}
	};
	page.on('requestfailed', finishNavigation);
	page.on('response', (response) => {
		// These responses leave the existing document in place.
		if ([204, 205].includes(response.status())) finishNavigation(response.request());
		else if (navigation === response.request()) navigationResponded = true;
	});
	page.on('websocket', (ws) => {
		if (!isAppWebSocket(ws)) return;
		const documentRecord = current;
		const since = () => Date.now() - documentRecord.armedAt;
		documentRecord.sockets++;
		ws.on('framesent', (frame) => applyWireFrame(documentRecord, 'out', parseWireFrame(frame.payload), since()));
		ws.on('framereceived', (frame) => applyWireFrame(documentRecord, 'in', parseWireFrame(frame.payload), since()));
	});
	return record;
}

/**
 * Wait for content that can only exist once a subscription delivered, and name
 * the subscription when it does not arrive.
 *
 * This is the gate for the failure that clears the connection wait and then
 * times out on the first thing the page renders from live data. Passing a
 * `stream` is what makes the verdict discriminating: without one the report can
 * only say that SOME subscription succeeded, which a page waiting on a
 * different stream is entitled to have happen while it still shows nothing.
 */
export async function waitForData(page, locator, /** @type {{ what?: string, stream?: string, timeout?: number }} */ { what, stream, timeout = 15000 } = {}) {
	const record = watchWire(page);
	try {
		await locator.waitFor({ state: 'visible', timeout });
	} catch (error) {
		error.message = `${error.message}\n\n--- stream probe: ${what ?? 'content'} ---\n${formatWire(record, { stream })}`;
		// Carried structurally as well as in the message: a spec asserting on
		// the verdict should not have to parse prose to reach it.
		error.wire = record;
		throw error;
	}
	return record;
}

/**
 * Wait for the application WebSocket. Register `onOpen` synchronously with
 * Playwright's websocket event so initial subscribe frames cannot race past
 * the test before it attaches frame listeners.
 */
export function waitForAppWebSocket(page, /** @type {{ timeout?: number, onOpen?: (socket: import('@playwright/test').WebSocket) => void }} */ { timeout = 15000, onOpen } = {}) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			page.off('websocket', handleWebSocket);
			reject(new Error(`Application WebSocket did not appear within ${timeout}ms`));
		}, timeout);

		function handleWebSocket(ws) {
			if (!isAppWebSocket(ws)) return;
			clearTimeout(timer);
			page.off('websocket', handleWebSocket);
			try {
				onOpen?.(ws);
				resolve(ws);
			} catch (error) {
				reject(error);
			}
		}

		page.on('websocket', handleWebSocket);
	});
}

/**
 * Create a fresh board and return its URL path.
 * Waits for WS connection before submitting to prevent RPC failures.
 */
export async function createBoard(page, name) {
	await page.goto('/');
	await waitForWS(page);
	await page.getByPlaceholder('New board name...').fill(name || `Test ${Date.now()}`);
	await page.getByRole('button', { name: 'Create' }).click();
	await page.waitForURL(/\/board\//, { timeout: 15000 });
	return new URL(page.url()).pathname;
}

/**
 * Get the canvas locator on a board page.
 */
export function getCanvas(page) {
	return page.locator('div.relative.w-full.overflow-auto');
}

/**
 * Double-click on the canvas at a given offset to create a note.
 * Uses absolute page coordinates offset from canvas top-left.
 */
export async function createNote(page, offsetX = 300, offsetY = 300, content = 'Note') {
	const canvas = getCanvas(page);
	const box = await canvas.boundingBox();
	const before = await getNotes(page).count();
	await page.mouse.dblclick(box.x + offsetX, box.y + offsetY);
	const draft = page.getByRole('textbox', { name: 'New note text' });
	await expect(draft).toBeFocused();
	await draft.fill(content);
	await draft.press('Control+Enter');
	await expect(draft).toHaveCount(0);
	await expect(getNotes(page)).toHaveCount(before + 1);
}

/**
 * Get all sticky note locators (the absolute-positioned cards).
 */
export function getNotes(page) {
	return page.getByTestId('board-note');
}

/**
 * The notes stream replaces the board's loading state with the canvas.
 * Other streams, including navbar presence, can still be loading.
 */
export async function waitForBoardReady(page) {
	await waitForWS(page);
	await waitForData(page, getCanvas(page), { what: 'board canvas', stream: 'boards/notes/notes' });
}

/**
 * Open a coarse-pointer (touch) page for target-size assertions. The
 * pointer-coarse: styles only apply on a genuinely coarse rung, so the
 * helper asserts `(pointer: coarse)` matches before handing the page
 * back - without that gate a fine-pointer context measures the compact
 * desktop sizes and the assertion is vacuous in whichever direction.
 * `javaScriptEnabled: false` gives a context that runs no page script, so
 * the page shows only its server-rendered markup. Caller closes the returned
 * context.
 */
export async function openTouchPage(browser, { width = 390, height = 844, javaScriptEnabled = true } = {}) {
const context = await browser.newContext({
		viewport: { width, height },
		hasTouch: true,
		isMobile: true,
		javaScriptEnabled
	});
	const page = await context.newPage();
	await page.goto('about:blank');
	expect(
		await page.evaluate(() => matchMedia('(pointer: coarse)').matches),
		'touch emulation must present a coarse pointer or every touch-target assertion is vacuous'
	).toBe(true);
	return { context, page };
}

/**
 * Assert a control's rendered box meets the platform touch floor.
 * 44px per Apple HIG / WCAG 2.5.8 AAA; pass minWidth: 0 for full-width
 * controls where only height is the constrained axis.
 */
export async function expectTouchTarget(locator, { minWidth = 44, minHeight = 44 } = {}) {
const box = await locator.boundingBox();
	expect(box, 'control must be visible to measure').not.toBeNull();
	if (minHeight > 0) expect(box.height, 'touch-target height').toBeGreaterThanOrEqual(minHeight);
	if (minWidth > 0) expect(box.width, 'touch-target width').toBeGreaterThanOrEqual(minWidth);
}

/**
 * Answer the first `times` requests for `rpc` on the app socket with a
 * refusal instead of passing them to the server. Every other frame passes
 * through. Arm it before the navigation; the returned record counts the
 * requests seen for `rpc` (with their times) and the app sockets opened.
 */
export async function refuseRpc(page, rpc, /** @type {{ times?: number, code?: string, retryAfter?: number }} */ { times = 1, code = 'SERVICE_UNAVAILABLE', retryAfter } = {}) {
	const seen = { attempts: 0, at: /** @type {number[]} */ ([]), connections: 0 };
	await page.routeWebSocket(/\/ws(\?|$)/, (socket) => {
		seen.connections++;
		const server = socket.connectToServer();
		socket.onMessage((payload) => {
			if (typeof payload !== 'string') return server.send(payload);
			const message = JSON.parse(payload);
			const requests = message.batch ?? [message];
			const request = requests.find((item) => item.rpc === rpc);
			if (!request) return server.send(payload);
			seen.at.push(Date.now());
			if (++seen.attempts > times) return server.send(payload);
			const other = requests.filter((item) => item !== request);
			if (other.length) server.send(JSON.stringify({ ...message, batch: other }));
			const data = { id: request.id, ok: false, code, error: 'Refused for this test', ...(retryAfter === undefined ? {} : { retryAfter }) };
			socket.send(JSON.stringify({ topic: '__rpc', event: request.id, data }));
		});
	});
	return seen;
}
