/**
 * The app-wide realtime client options, in one place.
 *
 * configure() is app-global and REPLACES the client config wholesale: a page
 * that calls it with only its page-local options silently drops everything
 * the root layout set. Every call site goes through configureApp(), which
 * merges the app defaults under the page's options, so a page can never
 * un-configure the app by accident.
 *
 * The defaults:
 *
 * - resumeGraceMs: when the last subscriber of a stream unsubs, realtime
 *   releases its WS handle but retains the in-memory data model
 *   (currentValue, _lastSeq, _lastVersion, _cursor) for this long. A resub
 *   within the window rides the retained seq into the subscribe envelope and
 *   the server gap-fills (from a stream's replay buffer, or through its
 *   delta.fromSeq) instead of cold-rehydrating. Default is 60s. /demos/from-seq
 *   retains 200 events at 1Hz (~200s) in both its replay buffer and its
 *   durable store; we extend grace to 10 min so a pause anywhere inside that
 *   span still resumes through the stream's gap fill rather than a reload.
 *
 * - protocolVersion: pairs with realtime({ protocolVersion }) in hooks.ws.js
 *   (one shared constant). A tab whose baked version is older than a
 *   freshly-deployed server gets the sticky 'outdated' health state and the
 *   layout's reload banner.
 */
import { configure } from 'svelte-realtime/client'
import { PROTOCOL_VERSION } from '$lib/protocol-version'

const BASE_OPTIONS = {
	resumeGraceMs: 600_000,
	protocolVersion: PROTOCOL_VERSION
}

let activeOptions = { ...BASE_OPTIONS }

/** Merge the app defaults and prior page-local options under new options. */
export function configureApp(options = {}) {
	if (typeof window === 'undefined') return
	activeOptions = {
		...BASE_OPTIONS,
		...activeOptions,
		...options
	}
	configure(activeOptions)
}
