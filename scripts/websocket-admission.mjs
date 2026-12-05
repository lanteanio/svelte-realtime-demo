/**
 * Keep high-volume local test admission out of deployable builds.
 *
 * Shipped capacity budget (8 GiB host, 4 app replicas, nofile=65536 per
 * container, shared with Postgres and Redis):
 * - Reserving ~2 GiB for OS/DB/Redis leaves ~1.5 GiB per app replica.
 * - Allowing an estimated 128 KiB per socket reserves about 250 MiB for
 *   2,000 sockets. Those sockets consume about 3.1% of the FD limit.
 * - Upgrade admission starts after TLS and bounds simultaneous session
 *   lookups and deferred upgrades. The 100/10s source upgrade rate limit
 *   applies per worker, and the auth-preflight setting is unused by this app.
 * - The app allows 80 live sockets per source per worker, a 4% share.
 */
function localLoadBuild(env) {
	return env.SRD_LOCAL_LOAD_TEST === '1'
		&& /^build-runs[\\/]srd-build-\d+-\d+$/.test(env.BUILD_OUT_DIR ?? '')
}

const LOCAL_CONNECTIONS = 12000

export function websocketSourceLimit(env = process.env) {
	return localLoadBuild(env) ? LOCAL_CONNECTIONS : 80
}

export function sessionRenewalInterval(env = process.env) {
	if (localLoadBuild(env) && env.SRD_LOCAL_E2E_SESSION_RENEWAL === '1') return 5_000
	return 20 * 60 * 1000
}

export function websocketAdmission(env = process.env) {
	const localHarness = localLoadBuild(env)
	return {
		upgradeRateLimit: localHarness ? 0 : 100,
		authPathRateLimit: localHarness ? 0 : 300,
		upgradeAdmission: {
			maxConcurrent: localHarness ? 4000 : 128,
			maxConnections: localHarness ? LOCAL_CONNECTIONS : 2000,
			perTickBudget: localHarness ? 256 : 64,
			maxDeferred: localHarness ? 4000 : 128
		}
	}
}
