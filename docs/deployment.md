# Deploy and upgrade the demo

Run commands from the repository root. Start with the [local setup](../README.md#run-it-locally) to try the app without a public host. See [host operations](operations.md) for access, backups and maintenance.

## Before upgrading

### Create or upgrade the database

The same checksummed migration path handles an empty database and every
upgrade. Run it before starting a new application revision.

```bash
npm run migrate
```

When upgrading to ordered durable alarms and versioned Redis idempotency
results, stop every older application replica before starting the upgraded
workers. Legacy Redis alarm rows acquire generation 1 on first use; no separate
row conversion is needed. Older writers must stay stopped so they cannot
overwrite the new generation or result envelope. Failed alarm executions remain
retained for an explicit operator retry; callback effects must be idempotent
before uncertain work is retried.

See the [migration reference](../migrations/README.md) for changes to existing rows and the effects of rolling back an image.

## Deploy with Docker Compose

The included `docker-compose.yml` sets up everything: app, Postgres, Redis, and a certbot container for automatic Let's Encrypt TLS. HTTPS out of the box, no reverse proxy.

Run Compose commands from the repository root. The operations scripts and
commands below select `docker-compose.yml` explicitly, so `COMPOSE_FILE`,
automatic override files and other default filenames cannot change the service
configuration. `COMPOSE_PROJECT_NAME` still selects the Compose project.

The app runs as 4 independent replicas by default using `network_mode: host`
and `SO_REUSEPORT`. The Linux kernel distributes incoming connections across
the processes. Redis handles cross-process pub/sub.

1. Point your domain's A record at the server.
2. On a fresh host, create a private `.env` in the repository root. Keep an
   existing deployment's file and credentials when upgrading.

   ```bash
   (umask 077 && cp -n .env.example .env)
   ```

   Edit `.env` before starting Compose. Replace the sample `DOMAIN` with
   your hostname, without `https://` or a path. Run `openssl rand -hex 32`
   separately for each password, secret or token. Use the same values on
   all replicas and keep the file out of Git.

   - Replace all three `change-me` values in `POSTGRES_PASSWORD`,
     `STICKYNOTES_APP_PASSWORD` and `DEMO_NEWS_WEBHOOK_SECRET`.
     Set `DEMO_PRIVACY_SECRET` too. Without it anyone with the source
     can reproduce the privacy demo's noise.
   - Set `ROOMS_CODE_SECRET` and `DEMO_OUTBOUND_WEBHOOK_SECRET` in
     production to replace the development defaults.
   - Set `METRICS_SCRAPE_TOKEN` on public deployments and supply it in
     your scraper's `X-Scrape-Token` header. In production `/metrics` and
     `/api/field-performance` fail closed (401) when unset unless
     `METRICS_ALLOW_UNAUTHENTICATED=1` is explicitly configured for trusted
     internal-only scraping.
     Set `REDIS_PASSWORD` if access extends beyond one trusted host.
     It is optional for loopback on a trusted host.
   - Leave `ADMIN_TOKEN` empty to deny all admin requests. Set a separate
     token only if you intend to use the admin plane.

   See [Environment variables](configuration.md#environment-variables) for the full list.
   Run `docker compose -f docker-compose.yml config --quiet` to validate
   the configuration without printing secrets. Compose accepts the sample
   values, so verify that you replaced them yourself.

3. Use the same hostname in place of `your-domain.com` to get the initial
   certificate. The explicit entrypoint is required because
   the long-running certbot service itself uses a shell renewal loop:

```bash
docker compose -f docker-compose.yml run --rm --entrypoint certbot -p 80:80 certbot certonly --standalone -d your-domain.com
```

4. Start everything:

```bash
docker compose -f docker-compose.yml up -d
```

The `migrate` service completes before any app replica is allowed to start.
The app listens on port 443 directly (host networking). Certbot checks for
renewals every 12 hours. Running replicas fingerprint the read-only source
certificate and key; after a renewed pair is stable, they restart gracefully
with independent jitter and copy the new material before accepting traffic.
Postgres and Redis data are persisted in Docker volumes.

For production updates, use `./scripts/deploy.sh`. It requires a clean checkout, builds
an image tagged with the exact Git revision, runs migrations, waits for every
replica's dependency-aware `/healthz` check, verifies the public page and
WebSocket upgrade, and restores the previous image automatically if readiness
or smoke verification fails.

To change the replica count, run the same deployment path. For example, to
deploy the latest fast-forward revision with six replicas:

```bash
APP_REPLICAS=6 ./scripts/deploy.sh
```

After verification, the script saves the revision tag for both `app` and
`migrate`, and the replica count, in the checkout's `.env`. Leave these two
managed lines in place. Subsequent deployments reuse that count. Use a regular
`.env` file, unset any exported `APP_IMAGE` and `APP_REPLICAS` first, and do
not edit the file or run another deployment during rollout. Avoid scaling
through Compose directly. It bypasses the migration and smoke checks, and
deployments made before this script saved the tag can revert to `:local`.

With a symlinked `.env`, custom `COMPOSE_ENV_FILES` or disabled env-file
loading, deployment leaves your configuration untouched. Save the printed
`export APP_IMAGE=... APP_REPLICAS=...` values in your Compose environment
and apply them in each new shell before using Compose or deploying again.

## Mixed versions and reconciliation

### Shared documents

Stop all old workers before introducing the versioned Kanban and editor
topics. Replace all workers together on rollback too. Older workers write
snapshots without checking the document version. The app protocol version
has changed, so existing tabs from the previous release need one reload.

The demo keeps existing Redis snapshots below both
[reset thresholds](limits.md#collaborative-documents) until the next reset.
Documents with at least 448 KiB of retained state or 7 KiB of sync history
start empty. The snapshot and its version expire together at 02:00 UTC by
the Redis clock. After a rollback, the next upgrade shortens a legacy
snapshot's lifetime to the existing version's deadline. After a reset,
Redis checks the version on each store so a late writer cannot restore old data.

### Trace accounting

The deployment script verifies that every old trace writer has drained, then reconciles retained logs in Redis. The gauge `demo_forget_trace_cutover_complete` becomes 1 when fleet totals are available. For a manual rollout, run `node scripts/reconcile-forget-traces.mjs --begin-rollout` before replacing workers and `node scripts/reconcile-forget-traces.mjs --after-drain` once all writers use the new image, with the application's `REDIS_URL`. Re-run the latter after a Redis index is lost.

A rollback to an image without per-source trace accounting can leave stale charges when that image erases or expires logs. After rolling forward, the after-drain reconciliation clears those charges once every old writer has stopped. Use the same `--after-drain` step when rolling forward manually.

### Chat reservations

During an upgrade, older writers can append before the shared byte accounting sees their changes. After all replicas use the new image, the deploy script starts a fresh inventory and rebuilds network totals from current leases and message charges. Sends and new custom room reservations can return `CHAT_CHECKING` during that rebuild. Older images can leave network room or byte totals overstated when they remove stored data without refunding its source charge. A fresh inventory after those writers drain reconciles the surviving records. An older image can also drop source stamps when it rebuilds message charges. If it releases and reopens a room with the same creator reservation, that room can retain its previous stamp until the lease ends. Unstamped records still count toward visitor or fleet limits until reclaimed.

The `demo_chat_reconciliation_ready` and `demo_chat_last_reconciled_timestamp_seconds` metrics identify a completed inventory and its Redis timestamp. An over-budget historic fleet can replace rows if the replacement preserves or reduces its byte count. Historic rooms without a recorded creator retain their fleet slot, and their next visitor can join without assuming ownership. Unattributed historic bytes reserve headroom against every sender until reclaimed. The `demo_chat_legacy_unattributed_rooms` and `demo_chat_legacy_unattributed_bytes` gauges report these balances.

### Pagination

For `/demos/pagination`, during a rolling upgrade older workers keep appending without the 200-row visitor cap and run the previous unbounded, non-atomic purge of entries past index 200; newer workers pin the legacy `demos:pagination:seeded` boot guard (`TTL -1`) so restarting older workers do not wipe the list, serve only the newest 200 visitor rows, drain up to 25 overflow rows on every append whenever the visitor count is at or above 200 (refusing with `FULL` while the post-trim backlog stays at or above 200), and clear all visitor rows on the next scheduled purge (unlinking an oversized legacy list while returning at most the 200 visible tail IDs).

### News and Top K

Replace workers together when moving between individual view events and
one-second updates, including during rollback. New workers can read both.
Old workers ignore the new leader's `views` events and can show stale rankings
while the shared News view counter continues advancing. The windows are
in memory and require no database conversion.

During a rolling deploy, an upgraded cron leader reads watcher counts from upgraded workers. Leaderboard tabs on older workers may wait for a view update until those workers drain. A leader can also pause a firehose when a remote count expires while its Redis subscription reconnects. A worker that loses the cron lease stops producing events. After a remote worker rejoins, News and Top K can pause for one more broadcast tick (one second) before the leader sees the new count. The same delay applies to periodic Jobs updates. Older workers do not report watchers for Jobs, so an upgraded leader may pause refresh until those clients reconnect or the older workers drain.

## Deployment recovery

An automatic rollback leaves the checkout at the failed revision and keeps
any completed migrations. The app runs the previous image and replica count
with `docker-compose.rollback.yml`, which disables container healthchecks for
images that predate `/healthz`. A successful rollback confirms running process
count, homepage and WebSocket upgrade only. Check the actual state with:

```bash
docker compose -f docker-compose.yml ps -q app | xargs -r docker inspect --format '{{.Name}} image={{.Config.Image}} running={{.State.Running}} health={{with index .State "Health"}}{{.Status}}{{else}}none{{end}}'
```

If automatic rollback fails, confirm that the target image is compatible with
the current schema and configuration. Use the full previous revision from
the deployment log and the previously healthy replica count. In Bash, with
Node installed on the host:

```bash
(
  set -euo pipefail
  : "${previous_revision:?set the previous full Git revision}"
  : "${previous_count:?set the previous healthy replica count}"
  : "${DEPLOY_BASE_URL:?set the public HTTPS origin}"
  [[ "$previous_revision" =~ ^[0-9a-f]{40}$ && "$previous_count" =~ ^[1-9][0-9]*$ ]]
  export APP_IMAGE="svelte-realtime-demo-app:$previous_revision" APP_REPLICAS="$previous_count"
  docker image inspect "$APP_IMAGE" --format '{{.Id}}'
  docker compose -f docker-compose.yml -f docker-compose.rollback.yml up -d --no-deps --no-build --pull never --force-recreate --scale "app=$APP_REPLICAS" app
  . scripts/compose-health.sh
  wait_for_app_running 180 "$APP_REPLICAS"
  node scripts/deployment-smoke.mjs "$DEPLOY_BASE_URL" --skip-readiness
)
```

This replaces the app replicas together and leaves the saved settings unchanged.
Do not start a maintenance restart or use a plain Compose update in this
state. Fix or revert the failing revision upstream, then run
`APP_REPLICAS="$previous_count" ./scripts/deploy.sh` with that known-good
count. Confirm the new image, healthy status on every app replica and the
normal deployment smoke before resuming maintenance.
