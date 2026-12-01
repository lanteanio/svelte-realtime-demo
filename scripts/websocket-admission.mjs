/**
 * Keep high-volume local test admission out of deployable builds.
 *
 * Shipped capacity budget (8 GiB host, 4 app replicas, nofile=65536 per
 * container, shared with Postgres and Redis):
 * - Reserving ~2 GiB for OS/DB/Redis leaves ~1.5 GiB per app replica.
 * - Steady-state per-socket memory and outbound buffering at scale was
 *   measured near 40 KiB/conn (up to ~128 KiB/conn under active fan-out),
 *   so 2,000 live sockets/worker (~80-256 MiB/worker, 8,000 fleet-wide)
 *   stays well below the memory share, pressure thresholds
 *   (memoryHeapUsedRatio: 0.97, publishRatePerSec: 10000), and ~3.1% of
 *   the 65,536 FD ceiling.
 * - Handshake admission (128 concurrent, 64/tick, 128 deferred) bounds
 *   concurrent TLS + Redis session lookups (1s timeout).
 * - Rate limits (100 upgrades / 10s, 300 auth preflights / 10s) are
 *   enforced per process (up to 400 upgrades / 10s and 1,200 auth
 *   preflights / 10s per address across 4 SO_REUSEPORT replicas).
 * - maxConnections has no per-address share (one address could claim all
 *   8,000 permits in ~200s); accepted for this public showcase to avoid
 *   penalizing large shared NATs while keeping a finite fleet ceiling.
 */
export function websocketAdmission(env = process.env) {
	const localHarness = env.SRD_LOCAL_LOAD_TEST === '1'
		&& /^build-runs[\\/]srd-build-\d+-\d+$/.test(env.BUILD_OUT_DIR ?? '')
	return {
		upgradeRateLimit: localHarness ? 0 : 100,
		authPathRateLimit: localHarness ? 0 : 300,
		upgradeAdmission: {
			maxConcurrent: localHarness ? 4000 : 128,
			maxConnections: localHarness ? 12000 : 2000,
			perTickBudget: localHarness ? 256 : 64,
			maxDeferred: localHarness ? 4000 : 128
		}
	}
}
