const connections = ['slow-2g', '2g', '3g', '4g']

export function fieldPerformanceDevice(navigator, window) {
	if (!window.matchMedia('(pointer: coarse)').matches) return 'desktop'
	if (window.innerWidth <= 768) return 'mobile'
	if (window.innerWidth <= 1024) return 'tablet'
	return 'unknown'
}

export function fieldPerformanceConnection(navigator) {
	const effectiveType = navigator.connection?.effectiveType
	return connections.includes(effectiveType) ? effectiveType : 'unknown'
}

export function collectFieldPerformance(window) {
	const { document, navigator } = window
	if (document.visibilityState !== 'visible') return () => {}
	const observers = []
	let lcp = null
	let cls = 0
	let burst = 0
	let firstShift = 0
	let lastShift = 0
	// Keep only durations, keyed by the browser's page-local interaction id.
	// An oversized trace is eligible but missing, never a partial ranking.
	const interactions = new Map()
	let overflow = false
	let sent = false
	const supported = { lcp: false, inp: false, cls: false }

	function observe(name, type, options, callback) {
		try {
			const types = window.PerformanceObserver.supportedEntryTypes
			if (types && !types.includes(type)) return
			const observer = new window.PerformanceObserver(list => {
				for (const entry of list.getEntries()) callback(entry)
			})
			observer.observe({ type, ...options })
			observers.push({ observer, callback })
			supported[name] = true
		} catch {}
	}

	observe('lcp', 'largest-contentful-paint', { buffered: true }, entry => {
		lcp = entry.startTime
	})
	observe('cls', 'layout-shift', { buffered: true }, entry => {
		if (entry.hadRecentInput) return
		const time = entry.startTime
		if (!burst || time - lastShift >= 1000 || time - firstShift >= 5000) {
			firstShift = time
			burst = 0
		}
		lastShift = time
		burst += entry.value
		cls = Math.max(cls, burst)
	})
	observe('inp', 'event', { buffered: true, durationThreshold: 16 }, entry => {
		const id = entry.interactionId
		if (!id || overflow) return
		if (interactions.size === 1024 && !interactions.has(id)) {
			overflow = true
			return
		}
		interactions.set(id, Math.max(interactions.get(id) ?? 0, entry.duration))
	})

	function send(event) {
		if (sent || (event?.type !== 'pagehide' && document.visibilityState !== 'hidden')) return
		sent = true
		for (const { observer, callback } of observers) {
			for (const entry of observer.takeRecords()) callback(entry)
			observer.disconnect()
		}
		const count = Math.max(interactions.size, window.performance?.interactionCount ?? 0)
		const durations = [...interactions.values()].sort((a, b) => b - a)
		const inp = overflow ? null : durations[Math.floor(count / 50)] ?? null
		interactions.clear()
		const sample = {
			schemaVersion: 1,
			device: fieldPerformanceDevice(navigator, window),
			connection: fieldPerformanceConnection(navigator),
			metrics: {
				lcp: { eligible: supported.lcp, value: lcp },
				inp: { eligible: supported.inp && count > 0, value: inp },
				cls: { eligible: supported.cls, value: supported.cls ? cls : null }
			}
		}
		const body = JSON.stringify(sample)
		// Keep the navigation sample separate from the visitor session and
		// the page URL, including on a board whose path contains its slug.
		void window.fetch('/api/field-performance', {
			method: 'POST', body, keepalive: true,
			mode: 'same-origin', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
			headers: { 'content-type': 'application/json' }
		}).catch(() => {})
	}

	window.addEventListener('pagehide', send)
	document.addEventListener('visibilitychange', send)
	return () => {
		window.removeEventListener('pagehide', send)
		document.removeEventListener('visibilitychange', send)
		for (const { observer } of observers) observer.disconnect()
	}
}
