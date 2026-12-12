# Svelte Realtime Demo

A collaborative sticky notes app built with [svelte-realtime](https://github.com/lanteanio/svelte-realtime), [svelte-adapter-uws](https://github.com/lanteanio/svelte-adapter-uws), and [svelte-adapter-uws-extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions).

**Official links:** [GitHub owner](https://github.com/lanteanio) | [Documentation](https://svelte-realtime.dev/) | [Live demo](https://svelte-realtime-demo.lantean.io/) | `svti.me` is the ecosystem-owned runtime-help redirect domain.

Open the page, get a random name, drop notes on a shared canvas. Every note, cursor, and color change syncs across all browsers in real time. No login, no friction.

**Try it now:** [svelte-realtime-demo.lantean.io](https://svelte-realtime-demo.lantean.io/) -- open two tabs and watch the magic.

**Source:** [github.com/lanteanio/svelte-realtime-demo](https://github.com/lanteanio/svelte-realtime-demo)

To run the demo locally, follow [Getting started](#getting-started) on the
`dev` branch. Start PostgreSQL and Redis, copy `dev.env.example` to `.env`,
then run `npm run migrate` and `npm run dev`. See [E2E tests](#e2e-tests)
for the browser setup.

---

## What it demonstrates

| Feature | Package | How it's used |
|---|---|---|
| `live()` RPC | svelte-realtime | Create, update, delete, and move notes |
| `live.stream()` crud merge | svelte-realtime | Notes on the canvas -- real-time CRUD |
| `live.stream()` set merge | svelte-realtime | Board settings (title, background color) |
| `live.stream()` latest merge | svelte-realtime | Activity ticker -- ephemeral ring buffer |
| `live.cron()` | svelte-realtime | Board cleanup -- delete stale boards every minute |
| `batch()` | svelte-realtime | Coalesce rapid note-drag moves into single WebSocket frames |
| `ctx.batch()` | svelte-realtime | Server-side batched publish for arrangement actions and cron cleanup |
| Optimistic updates | svelte-realtime | Note position updates instantly on drag, server confirms async |
| `status` store | svelte-adapter-uws | Connection status dot in navbar (green/yellow/red) |
| Redis pub/sub bus | extensions | Multi-instance deployment with cross-instance updates |
| Input validation | server | Board titles, note content, colors, and coordinates are validated and bounded |
| Rate limiting | extensions | 100 action RPCs per 10 seconds per visitor and 800 per network across replicas |
| Presence | extensions | Who's online globally and on each board, with heartbeat + maxAge cleanup |
| Cursors | extensions | Live cursor overlay with an 8 ms per-topic interval by default |
| Cursor snapshots | extensions | Joining users instantly see existing cursor positions |
| Circuit breaker | extensions | Redis failures degrade gracefully instead of blocking |
| Real-time unsubscribe | adapter 0.4.0 | Presence and cursors clean up immediately on page navigation |
| Canvas rendering | demo | 1000 cursors at 60fps via Canvas 2D with bitmap label caching |
| Batch SQL | demo | FAB actions (tidy, rearrange, shuffle, group) use a single query via `unnest()` |
| Board TTL | demo | Boards auto-delete after 1 hour of inactivity, with live countdown timer |
| Mobile support | demo | Touch dragging, responsive navbar, controls visible without hover |

The table above covers the sticky-notes board. Beyond it, the app ships a
gallery of focused demo pages, one per framework primitive.

---

## Demo gallery

See [demo routes and behavior](FEATURE-QUALITY.md) for what each page demonstrates and where its browser coverage lives.

Every page lives at `/demos/<slug>`, backed by one module in
`src/live/demos/` and one Playwright spec in `test/e2e/`.

| Route | What it shows |
|---|---|
| `checkout` | Idempotency under a retry storm |
| `counter-resume` | Reconnect-resume with no flicker |
| `chat` | Shared chat rooms with presence and retained-message limits per visitor, network and cluster. |
| `todos-rollback` | Optimistic mutate with rollback |
| `denials` | Subscribe denials with org switcher |
| `pressure` | Admission-shedding control panel |
| `chaos` | Deterministic chaos (seeded drop rate) |
| `notifications` | Push, reply, schedule |
| `topk` | Top-K leaderboards: four windows, one config |
| `news` | Cron + windowed aggregate + derived + inbound webhook |
| `jobs` | Durable task runner with fencing, retries, and PostgreSQL submission receipts recoverable for 10 minutes |
| `cluster-cron` | Leader election: one leader, one tick |
| `upload` | Streaming uploads with content-addressed dedup |
| `auctions` | Deadline-bounded bid race over live.push |
| `schema-evolution` | Subscribe-time migrate hooks |
| `flash-sales` | Atomic inventory across workers (Redis script), per-worker queues (live.lock) |
| `pagination` | Cursor-based load-more with live merges. Keeps the 200 seed entries and up to 200 visitor entries. Shared retained rows, allocated Redis list bytes and visitor rows awaiting purge are exposed at `/metrics`. |
| `effect` | Server-side reactive side effects |
| `from-seq` | Replay buffer or delta.fromSeq gap fill |
| `collab-editor` | CRDT-anchored selections vs raw offsets |
| `multiplayer` | Full-surface room: cursors, locks, typing, reactions |
| `kanban` | Shared CRDT document, zero RPC handlers |
| `offline` | Offline queue: post now, sync later, replay once |
| `arena` | Area-of-interest culling with LOD bands |
| `shooter` | Lag-compensated hit testing |
| `lobbies` | Room browser, ownership, share codes |
| `tenants` | Tenant-scoped scratchpad |
| `flags` | Feature flags: flip once, everywhere |
| `alarms` | Durable one-shot timers that survive restarts |
| `forget` | Right to erasure in every tenant scope, with a per-surface audit. Trace bursts share a 256-visitor, 1 MiB budget with a 16-visitor share per source. Each visitor can retain up to 96 rows and 8 KiB until one hour after the first write. |
| `privacy` | k-anonymity + differential privacy aggregates |
| `ops` | The introspection dashboard |
| `outbound-webhooks` | Sign, retry, dead-letter, replay |
| `phases` | Attach lifecycle + atomic publish batch |

Visitors with a tenant selected share the public boards, todos, phases feed,
feature flags, auctions, flash sales, effect feeds, job status, scheduled
notifications and activity, chat messages, uploads, pressure ticks and shed log,
audit logs, newsroom stories, and webhook delivery history. Tenant chaos ticks
stay scoped to the active session's tenant, and tenant privacy submissions feed
the shared round. The scratchpad and alarms keep their own state per tenant.

The deployment script verifies that every old trace writer has drained, then reconciles retained logs in Redis. The gauge `demo_forget_trace_cutover_complete` becomes 1 when fleet totals are available. For a manual rollout, run `node scripts/reconcile-forget-traces.mjs --begin-rollout` before replacing workers and `node scripts/reconcile-forget-traces.mjs --after-drain` once all writers use the new image, with the application's `REDIS_URL`. Re-run the latter after a Redis index is lost.

A rollback to an image without per-source trace accounting can leave stale charges when that image erases or expires logs. After rolling forward, the after-drain reconciliation clears those charges once every old writer has stopped. Use the same `--after-drain` step when rolling forward manually.

Chat reserves up to eight custom rooms and 64 KiB of retained messages per visitor. Visitors without a session cookie share those limits with other anonymous visitors on the same network. All visitors on one IPv4 address or IPv6 /64 share a ceiling of 16 custom rooms and 256 KiB. The cluster ceilings are 200 custom rooms and 8 MiB.

The network that opens a room keeps its reservation until the lease ends. The sender's network keeps its byte charge until the message is removed. Passive subscriptions refresh a reserved room only for members of its opening network. Accepted posts refresh the room for any sender. Offered rooms and historic rooms without a source stamp can still refresh through any subscriber. Rooms retain up to their newest 100 messages. Messages expire two hours after the last post, including in occupied rooms. Each purge tick visits up to four rooms and removes up to eight messages per room.

During an upgrade, older writers can append before the shared byte accounting sees their changes. After all replicas use the new image, the deploy script starts a fresh inventory and rebuilds network totals from current leases and message charges. Sends and new custom room reservations can return `CHAT_CHECKING` during that rebuild. Older images can leave network room or byte totals overstated when they remove stored data without refunding its source charge. A fresh inventory after those writers drain reconciles the surviving records. An older image can also drop source stamps when it rebuilds message charges. If it releases and reopens a room with the same creator reservation, that room can retain its previous stamp until the lease ends. Unstamped records still count toward visitor or fleet limits until reclaimed.

The `demo_chat_reconciliation_ready` and `demo_chat_last_reconciled_timestamp_seconds` metrics identify a completed inventory and its Redis timestamp. An over-budget historic fleet can replace rows if the replacement preserves or reduces its byte count. Historic rooms without a recorded creator retain their fleet slot, and their next visitor can join without assuming ownership. Unattributed historic bytes reserve headroom against every sender until reclaimed. The `demo_chat_legacy_unattributed_rooms` and `demo_chat_legacy_unattributed_bytes` gauges report these balances.

For `/demos/pagination`, during a rolling upgrade older workers keep appending without the 200-row visitor cap and run the previous unbounded, non-atomic purge of entries past index 200; newer workers pin the legacy `demos:pagination:seeded` boot guard (`TTL -1`) so restarting older workers do not wipe the list, serve only the newest 200 visitor rows, drain up to 25 overflow rows on every append whenever the visitor count is at or above 200 (refusing with `FULL` while the post-trim backlog stays at or above 200), and clear all visitor rows on the next scheduled purge (unlinking an oversized legacy list while returning at most the 200 visible tail IDs).

News and Top-K controls pair each Redis write with an atomic revision. Their
pages ignore older stream revisions and reconcile notifications with serialized
snapshot RPCs. A cold load or reconnect makes one snapshot read per control:
two for Top-K, one for News. Returning by client-side navigation within the ten-minute
stream resume window makes two snapshot reads per control, for the retained value and then
the resumed snapshot: four reads for Top-K, two for News. Each notification burst
also reads the notified control; a notification during a read triggers another
read after it finishes. This recovers writes hidden by browser frame batching
and rebases the page's revision baseline after Redis resets, without reloading.

---

## Board lifecycle

Board names wrap visibly at narrow widths. Use the Rename board button or double-click the title to edit it; Enter saves. The canvas fills the space between the board header and activity bar, so wrapping controls do not push its bottom below the viewport.

Undo restores notes you deleted within the last 30 seconds, for every visitor. Use the deletion toast or Ctrl/Cmd+Z outside text fields; recent deletions are available again after reload. Each restore is accepted once and never replaces an existing note. Creating, editing, moving and arranging notes are excluded, and there is no redo. Deletion snapshots expire after 30 seconds and are removed by a minute cleanup task. PostgreSQL deployments require migration `004_note_deletion_undo.sql` before starting the new app.

Boards are ephemeral by design. Every board starts with a 1-hour countdown. Any meaningful action (create/edit/delete a note, change settings, run an arrangement) resets the timer. Boards with no activity for 1 hour are deleted automatically by a server-side cron job.

Replicas using PostgreSQL share these retained-storage limits for board and note writes. The in-memory fallback applies the same limits to its process-local data.

| Scope | Boards | Notes | Retained bytes |
| --- | ---: | ---: | ---: |
| Deployment | 256 | 8,192 | 8 MiB |
| Board | 1 | 384 | 512 KiB |
| Visitor | 8 | 512 | 768 KiB |
| Network address | 16 | 512 | 512 KiB |

Both cookie-backed and cookie-less connections use the network share. Visitors
without a session cookie also share the visitor allowance for their address.
Board and note records keep a network stamp derived from a keyed address digest
until the records are removed, including after Forget me detaches the visitor's
own stamp.

Note storage includes archived notes and undoable deletions. The retained charge for a deleted note is released when its undo receipt is removed. The byte charge includes UTF-8 text and fixed row overhead. A write that would grow an exhausted budget returns `FULL`; a smaller edit can still release capacity. The protected `stress-me-out` board keeps its URL. The minute cleanup removes up to 32 of its notes older than 24 hours and publishes their removals. An oversized pre-upgrade board that goes stale releases up to 32 child rows per cleanup before the parent can expire. Each note snapshot or arrangement handles at most 384 visible notes. An arrangement publishes at most 384 note updates and one activity entry.

The `/metrics` response exposes `demo_board_capacity_used` and `demo_board_capacity_limit` by `scope` and `resource`. The fleet sample is a total. Board, visitor and network samples report the largest current value for each resource without including identifiers. `demo_board_capacity_rejections_total` counts refusals on the serving replica by scope.


The `stress-me-out` board is exempt -- it's auto-created on startup and never expires. The E2E stress tests use it.

Countdown timers are visible on every board card (home page) and in the board header. They use the DaisyUI countdown component and change color as the deadline approaches: neutral > 10 min, warning 5-10 min, error < 5 min.

---

## Performance

Stress-tested with 1000 simultaneous bot users on a single board, all moving cursors.

Deployable builds allow 100 WebSocket upgrades per source every 10 seconds on
each worker, up to 400 per source across four `SO_REUSEPORT` replicas. After TLS,
each worker allows at most 128 concurrent upgrade requests, 64 upgrades per tick,
128 deferred upgrades, and 2,000 reserved or live sockets. The configured auth
preflight limit is unused because the demo has no `authenticate` hook.

The 8 GiB host budget reserves about 2 GiB for the OS, PostgreSQL and Redis,
leaving about 1.5 GiB per worker. At a planning estimate of 128 KiB per socket,
2,000 sockets would use about 250 MiB per worker and 3.1% of its 65,536 file
descriptors. The four workers support up to 8,000 sockets in total.

The app allows a source up to 80 live sockets per worker, a 4% share. Visitors
behind a shared IPv4 address or within the same IPv6 /64 share that allowance,
with or without an identity cookie. Closing a socket frees its permit. At
capacity the app completes the handshake only to send a `1013` close reason
the browser can display. These sockets join no app subscriptions and count
in `ws_source_open_refused_total`. The browser retries automatically.

Adapter refusals use HTTP `403` for foreign origins, `429` for upgrade rate and
`503` for capacity. The adapter's metrics registry is separate, so these
refusals do not appear in `/metrics`. `WS_DEBUG=1` logs these refusals along with
opens, closes, and subscribes. Enable
tracing to record refusal spans. The local E2E load build under `build-runs/`
allows higher socket ceilings and disables upgrade rate limiting. The admission
tier (`npm run test:e2e:admission`) builds with the shipped limits and verifies
them against two local workers. An ingress run from one address against four
deployed workers can hold up to 320 concurrent sockets before accounting for
other visitors from that network.

On the notifications demo, `demo_notification_queue_entries` counts indexed
pending slots and `demo_notification_queue_bytes` sums their serialized
payload bytes in Redis. `demo_notification_queue_oldest_overdue_seconds`
reports how far the first pending deadline is past due. Each replica reads
the same queue, so use a single replica or the maximum across replicas for
these gauges. When Redis cannot answer the scrape in 250 ms, the response
omits the three gauges. The rest of the metrics remain available.

The newsroom allows 32 pending requests per worker, with up to two per network
address bucket, so 16 address buckets must hold requests open at the same time
to make a worker answer "Newsroom is busy". Each request gets two seconds to
deliver up to 4096 body bytes, and a declared length above that is refused
before it takes a slot. After HMAC, timestamp and story ID
verification, Redis checks the receipt and records a new story within the same
operation. Only new stories count toward the 120-publish-per-minute fleet budget
and the 12-publish share per address digest. A request that ends before
verification succeeds (unsigned, forged or expired, or a body that timed out,
was aborted, was not UTF-8 or ran past 4096 bytes) uses a separate allowance of
20 per address digest per minute, with up to 1024 address digests tracked per
minute. Once Redis reports that allowance spent, the worker refuses that address
bucket for 60 seconds before reading its body. The story list holds 24 rows of at most 2048 bytes.
`demo_news_webhook_requests_total` counts HTTP responses by status.
`demo_news_story_rows`, `demo_news_cleanup_backlog` and
`demo_news_cleanup_age_seconds` report shared Redis state. A cleanup age of
-1 means the first trim has yet to run. `demo_news_cleanup_seconds` measures
the trimming worker's elapsed time and `demo_news_lifetime_groups` reports
the last lifetime aggregate cardinality observed by each replica.

Ordinary JSON RPCs have a 100-call budget per 10 seconds (on the currently
pinned `svelte-realtime` release, binary ingress targets run outside the
before-execute hook and are not charged against this budget). HTTP-issued
identities keep separate budgets. Cookie-less WebSocket connections share one
anonymous source-address budget across reconnects and across all replicas (IPv6
uses a /64). Redis stores the shared HMAC key and receives a keyed digest
rather than the source address.

Identity persistence admits at most 600 new sessions per Redis minute (up to 120
per source) within 10,000 active persisted sessions across the deployment. New
sessions start in a 5-minute probation window (capped at 3,000 unconfirmed
sessions across the deployment, 120 unconfirmed per source, and 1,000 total
retained per source). Returning the cookie earns a one-hour sliding expiry.
A return at least 30 minutes after confirmation earns one day. A return at
least 12 hours after the one-day promotion earns 30 days. HTTP reads, WebSocket
upgrades, and profile updates follow the same stages. Each worker also refreshes
each session with an open WebSocket every 20 minutes, including when a visitor
navigates without a new page request. Refreshes extend the corresponding
capacity reservation atomically. A full or unavailable
session store leaves a new page visitor ephemeral and issues no unusable cookie.
The session hash contains the keyed address digest. A sorted set per digest
holds the session IDs and their deadlines for up to 30 days.
Capacity reservations expire with their sessions, and session admission never
scans profile keys. Sessions created by older versions acquire a reservation
before their next refresh; when capacity is full their original expiry is left
unchanged.

| Metric | Result |
|---|---|
| Connections | 1000/1000 (100%) |
| Connect time | ~8 seconds |
| FPS (1000 cursors) | 60 |
| p50 frame time | 16.7ms |
| p95 frame time | 18.0ms |
| JS heap | 9.5 MB |
| Server responsive | Yes |

Key optimizations:
- **Canvas 2D** instead of SVG for cursors (zero DOM diffing per frame)
- **Bitmap label cache** -- user names rendered to offscreen canvases once, then `drawImage()` per frame
- **rAF cursor throttle** -- outbound cursor moves coalesced to one per animation frame
- **Per-topic broadcast budget** -- each replica sends up to 1,024 movers per board every 8 ms by default (up to 125 ticks per second)
- **RAF event batching** -- incoming WebSocket events coalesced into one Svelte store update per frame
- **Batched publish** -- arrangement actions publish all note updates + activity in a single `ctx.batch()` call instead of N+1 individual publishes
- **Batch SQL** -- arrangement actions update all notes in a single `unnest()` query instead of N+1
- **Direct DOM drag** -- note dragging bypasses Svelte reactivity during the drag for smooth touch performance
- **Delayed handoff** -- local drag position held for 300ms after release to avoid snap-back jitter

For OS-level tuning (sysctl, ulimits, conntrack), see the [svelte-adapter-uws production docs](https://github.com/lanteanio/svelte-adapter-uws#os-tuning-for-production).

---

## Tech stack

- **Frontend** -- SvelteKit, Svelte 5 (runes), Tailwind CSS v4, DaisyUI v5
- **Server** -- svelte-adapter-uws (uWebSockets.js)
- **Realtime** -- svelte-realtime (RPC + live streams over WebSocket)
- **Extensions** -- svelte-adapter-uws-extensions (Redis-backed presence, cursors, pub/sub, rate limiting, circuit breaker)
- **Database** -- PostgreSQL, with an in-memory board store for development
- **Cache & pub/sub** -- Redis, including in development

---

## Getting started

### Prerequisites

- Node.js 22.19 or newer on the 22.x line, 24.x or 26.x. The native
  uWebSockets.js addon ships binaries for Windows x64, macOS x64 and arm64,
  and Linux x64 and arm64 with glibc 2.38 or newer. Use Debian 13 or Ubuntu
  24.04, for example. Alpine Linux (musl) cannot run the app.
- Docker for the local services, or your own PostgreSQL (tested on 17)
  and Redis 7.4+ or Valkey 9.0+. Presence requires per-field expiry.
  The [E2E tests](#e2e-tests) always require Docker.

### Install

Use Bash to check out the 0.6 demo on the `dev` branch.

```bash
git clone --branch dev https://github.com/lanteanio/svelte-realtime-demo.git
cd svelte-realtime-demo
npm ci
```

### Start local services

Start dedicated containers on loopback and copy the
[local template](dev.env.example). To use existing services or different
ports, adjust both URLs in your copy of `.env`. You can skip the Docker
commands if both services already run.

```bash
docker run -d --name srdemo-pg -p 127.0.0.1:5434:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=stickynotes postgres:17-alpine
docker run -d --name srdemo-redis -p 127.0.0.1:6380:6379 redis:7.4-alpine
cp dev.env.example .env
```

On subsequent visits, restart stopped containers with
`docker start srdemo-pg srdemo-redis`. Before migrating, check for
`accepting connections` and `PONG`. If PostgreSQL is still initializing,
wait a few seconds and check again.

```bash
docker exec srdemo-pg pg_isready -h 127.0.0.1 -U postgres -d stickynotes
docker exec srdemo-redis redis-cli ping
```

Use [`.env.example`](.env.example) only for the Compose deployment. Shell
variables take precedence over values in `.env`, so check `DATABASE_URL`
and `REDIS_URL` before connecting to the local services.

### Create or upgrade the database

The same checksummed migration path handles an empty database and every
upgrade. Run it before starting a new application revision:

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

### Dev mode

```bash
npm run dev
```

Open the URL Vite prints. The first request compiles the app and can take a
minute. Create a board and open its URL in a second tab. Double-click the
canvas, type a note and click outside it. The note should appear in the other
tab without a refresh.

Redis is required even for one worker. If the page loads but keeps reconnecting,
check `REDIS_URL` and the Redis service. WebSocket admission uses a secret stored
there. For board-only experiments you can omit `DATABASE_URL` and skip migrations.
Boards then live in memory until restart and database-backed features such as
Jobs are unavailable.

### Run a production build locally

Stop Vite and keep the local services running. Start the server on loopback
with production diagnostics settings and a fresh webhook secret for this run.

```bash
npm run build
HOST=127.0.0.1 NODE_ENV=production \
  DEMO_NEWS_WEBHOOK_SECRET=$(node -p "require('node:crypto').randomBytes(32).toString('hex')") npm start
```

Visit [the health check](http://127.0.0.1:3000/healthz) and check that
PostgreSQL, Redis and Jobs report `ok`. For a public deployment, configure
persistent secrets and TLS as described below.

### Deploy with Docker Compose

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
     your scraper's `X-Scrape-Token` header. Otherwise `/metrics` is open.
     Set `REDIS_PASSWORD` if access extends beyond one trusted host.
     It is optional for loopback on a trusted host.
   - Leave `ADMIN_TOKEN` empty to deny all admin requests. Set a separate
     token only if you intend to use the admin plane.

   See [Environment variables](#environment-variables) for the full list.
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

### Deployment recovery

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

### Host access policy

Inbound filtering runs on the host with the iptables-nft backend. It does not
rely on an unverified provider firewall. The canonical rules and systemd unit
are [demo-access-firewall.sh](scripts/host/demo-access-firewall.sh) and
[demo-access-firewall.service](scripts/host/demo-access-firewall.service). The
host installs them as `/usr/local/sbin/demo-access-firewall` (root, mode 0700)
and `/etc/systemd/system/demo-access-firewall.service` (root, mode 0644). The
tracked `demo-access-firewall.service` orders application of both address
families before network configuration, the SSH socket and Docker start.
Installing or replacing either file on the host requires operator approval. Once
installed, keep both copies identical to the copies in this repository.

`INPUT` enters `DEMO-INPUT`: allow loopback, established/related traffic,
TCP 22/80/443, ICMP and ICMPv6, and IPv4 DHCP replies from UDP 67 to 68 on
`eth0`; drop invalid traffic and all other inbound traffic. ICMPv6 includes
neighbor discovery required for IPv6 connectivity. Outbound policy is unchanged.
Postgres and Redis publish only on IPv4 loopback, not public interfaces.

Docker DNAT traffic traverses `DOCKER-USER` and `DEMO-FORWARD`. The policy
returns established/related traffic and traffic not arriving on `eth0` to Docker's
own rules. New TCP ingress on `eth0` is allowed to continue only when the
conntrack **original destination port** is 22, 80 or 443; other forwarded ingress
is dropped. Matching the original port covers published ports even when Docker
rewrites their destination. Docker remains responsible for its remaining
forwarding and NAT rules. The script preserves unrelated rules and policies.

SSH uses key authentication on TCP 22, including root key login, with
`PasswordAuthentication no`, `KbdInteractiveAuthentication no`,
`X11Forwarding no`, `AllowTcpForwarding no` and `MaxAuthTries 3`.
Verify effective settings with `sshd -T`; do not infer them from a single file.

Changes require an approved access window, a working independent SSH session,
a tested timed rollback and a fresh login before confirmation. Validate both
families before applying, keep rollback armed until external HTTPS/readiness
and connection checks pass, and compare unrelated rules before/after. Never
flush the global ruleset. Installation or replacement does not itself prove
restart survival: verify the service and effective rules after the next approved
host restart. From an external machine verify TCP 22 and 443, closed dependency
ports, and TCP 80 while the certificate challenge listener is active. Verify
IPv6 from an IPv6-capable external machine; IPv4 results do not cover IPv6.

Read-only host verification. The `cmp` checks need a host checkout that includes
`scripts/host/` and both files installed at the paths above; a deployment does
not install them. A successful oneshot service does not prove its rules are
still installed, so check the jumps in both address families as well:

```bash
systemctl is-enabled --quiet demo-access-firewall.service
systemctl is-active --quiet demo-access-firewall.service
sudo iptables -C INPUT -j DEMO-INPUT
sudo iptables -C DOCKER-USER -j DEMO-FORWARD
sudo ip6tables -C INPUT -j DEMO-INPUT
sudo ip6tables -C DOCKER-USER -j DEMO-FORWARD
cmp scripts/host/demo-access-firewall.sh /usr/local/sbin/demo-access-firewall
cmp scripts/host/demo-access-firewall.service /etc/systemd/system/demo-access-firewall.service
sudo iptables -S DEMO-INPUT
sudo iptables -S DOCKER-USER
sudo iptables -S DEMO-FORWARD
sudo ip6tables -S DEMO-INPUT
sudo ip6tables -S DOCKER-USER
sudo ip6tables -S DEMO-FORWARD
sudo sshd -T | grep -E '^(passwordauthentication|kbdinteractiveauthentication|x11forwarding|allowtcpforwarding|maxauthtries|pubkeyauthentication|permitrootlogin|port) '
```

### Backups and recovery

For the standard deployment, run a backup nightly and before migrations or
host maintenance. No scheduler is installed automatically. As root in the
clean deployment checkout with a regular `.env`, the intended Git revision
running and both data services healthy, run:

```bash
bash scripts/host/verify-backup.sh --create
```

This writes a new private directory under `/root/.maintenance-backups` and
verifies it into a sibling directory ending in `-result`. It uses
`pg_dump -Fc`, `pg_dumpall --globals-only`, Redis `SAVE` and a copy of the
certificate volume, `.env` and Git revision. `SAVE` blocks Redis while it
writes. The snapshots are sequential. For a common recovery point, stop
writers first (`docker compose -f docker-compose.yml stop app`), then start
them again after capture (`docker compose -f docker-compose.yml start app`).
Avoid certificate renewal or deployments during capture. Save any external
configuration separately.

Keep both directories together with the matching source and image, encrypted
off-host. A suggested rotation is seven nightly sets and four weekly sets.
Keep the last verified recovery point until its replacement passes. Remove
expired copies from every location. These archives include visitor data, role
credentials and private keys.

#### Recover on a fresh Linux host

Use trusted backups only. Verify authenticity independently before restoring
SQL or configuration. Retain the old host and volumes offline. Copy the pair
back to the original absolute paths, set `backup` to the backup directory,
and check out the revision printed by
`tar -xOzf "$backup/configuration.tgz" revision`. Use a fresh checkout with
no `.env`, no exported configuration overrides and no existing Compose
volumes for this project. Keep traffic off the new host during recovery.

```bash
bash scripts/host/verify-backup.sh --restore-empty "$backup"
```

This checks the saved hashes, restores `.env` and certificates, applies the
role dump to the initialized cluster and restores the database. It renames
the initial empty database to `empty_before_restore`. Redis loads the RDB and
builds the append-only files before the regular service starts. The command
then runs the isolated check below into `$backup-restored`. Require
`full_restore_check=passed` and all three `current_source_*` matches. On
failure, keep the partial recovery isolated and retry with fresh paths and
volumes after diagnosis. Check certificate validity and account for deletions,
revoked sessions and key rotations since the backup before restoring access.

Load the saved app image under its original tag or rebuild it from that exact
checkout with `docker compose -f docker-compose.yml build app`. Start the app
with its normal migration and health checks, then test the restored host
using its public name (override local DNS for the test). Resume certificate
renewal once that domain points to the host.

```bash
docker compose -f docker-compose.yml up --no-build -d --wait app
node scripts/deployment-smoke.mjs https://your-domain.example
docker compose -f docker-compose.yml up -d certbot
```

#### Backup restore verification

On the Linux Docker host, from the deployment checkout, run:

```bash
bash scripts/host/verify-backup.sh /absolute/backup-directory /absolute/new-private-result-directory
```

The backup directory must contain regular, non-symlink `database.dump` (a
PostgreSQL custom-format archive), `roles.sql` (the matching global roles dump),
`redis.rdb` and `configuration.tgz`. Use a new absolute result directory with no
symlink components. Python 3, Bash, GNU coreutils and Docker Compose are required.
The procedure reads the healthy running Postgres and Redis container image IDs,
uses those exact local images with `--pull never`, and verifies the source
containers remain healthy. It does not change the live database or Redis data.
Run it with enough host headroom for a 512 MiB Postgres verifier and a 256 MiB
Redis verifier; each is limited to 150 seconds and runs with `--network none`.

Postgres restores `roles.sql` with `ON_ERROR_STOP` and the database with
`pg_restore --exit-on-error --create`, preserving owners and ACLs. It compares
restored table counts and exact COPY payloads against the archive, so a zero
exit status on its own does not count as a passing restore. The checker accepts
lower-case application table names with optional double quotes and a simple
database identifier; unfamiliar dump shapes fail closed. Redis must load the RDB
into an isolated server and account for every checked key as loaded or expired
at load. Temporary database files, COPY payloads and role hashes stay in
container tmpfs; containers are removed on exit. Roles are compared by SHA-256
digests produced inside the query pipeline, never by retained password-hash
files. Memberships between two PostgreSQL-owned `pg_` roles are excluded from
the source comparison because initdb assigns their grantor to its bootstrap
administrator. Every membership involving an application role remains in the
comparison.

A zero exit with `full_restore_check=passed` creates `result.json` in the private
result directory. It records image IDs, backup file checksums, UTC times, table
counts, Redis counts and comparisons against the current source. Current source
counts, ownership or roles may differ from an older backup; inspect those
booleans separately from archive restoration and decide whether the recovery
point is acceptable. The configuration archive is checksummed but not restored
by this database check. Record separate configuration/certificate recovery
coverage before maintenance. A failure or missing `result.json` is incomplete;
retain the private result directory and investigate rather than treating it as
a successful restore. Detailed restore-step logs remain in container tmpfs and
are destroyed on exit because database errors can echo credential statements.
The retained outer stderr files may therefore be empty even when a restore fails.

Result directories are mode 0700 and files mode 0600. Keep the latest successful
record and records for retained backup sets; remove superseded evidence under
the backup retention policy. They contain aggregate table counts, ownership
metadata and role digests, not passwords or password hashes. Protect the original
roles backup as credential material. Do not copy its content into logs or tickets.
Offline validation: `python3 -m unittest discover -s test/host -v`.

### Maintenance restart

A host restart interrupts all app replicas, Postgres and Redis together. Reserve
an outage window with the operator before restarting for installed kernel or
system-library updates. These steps run in Bash on the Linux deployment host,
from its existing checkout. Record the chosen host, window, expected downtime,
operator and recovery deadline in the private maintenance record.

Before requesting execution approval:

1. Confirm provider-console access works for this host and identify the person
   who can use it if SSH does not return. Confirm how to select the previously
   working installed kernel in its boot menu. Do not assume console access or a
   usable previous kernel is available.
2. Verify the backup record: Postgres backup time and location, Redis persistence
   and backup coverage, and recoverable deployment configuration and certificates.
   Confirm the required recovery point and the last successful restore check.
   Docker volumes alone are persistence, not a backup. If recovery evidence is
   missing, stop and arrange backup/restore preparation before the outage.
3. Capture the current kernel, pending restart markers, installed boot files,
   service state, volume names, replica count and immutable image identities.
   Keep this inventory private; do not print container environment variables or
   `.env` contents. Confirm the expected next kernel from the installed boot
   configuration; the restart marker alone does not identify what will boot.

```bash
uname -r
uptime
systemctl --failed
systemctl is-enabled docker
systemctl is-active docker
if [ -f /var/run/reboot-required ]; then cat /var/run/reboot-required; fi
if [ -f /var/run/reboot-required.pkgs ]; then cat /var/run/reboot-required.pkgs; fi
ls -l /boot/vmlinuz-* /boot/initrd.img-*
git rev-parse HEAD
git status --short
docker compose -f docker-compose.yml ps -a
for id in $(docker compose -f docker-compose.yml ps -a -q app postgres redis certbot); do
  docker inspect --format '{{.Name}} image={{.Config.Image}} digest={{.Image}} restart={{.HostConfig.RestartPolicy.Name}} running={{.State.Running}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id"
  docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' "$id"
done
```

Record the healthy running app count and image digest before proceeding; mixed
images or an unhealthy baseline need investigation first. Confirm the containers'
restart policies and Docker boot enablement will bring the existing stack back.
Keep the current image locally available. Save a private, persistent baseline on
the host before the restart. Set `MAINT_RECORD_DIR` to a new absolute directory
outside temporary storage, `MAINT_EXPECTED_REPLICAS` to the healthy app count and
`MAINT_EXPECTED_KERNEL` to the installed kernel selected for the next boot:

```bash
(
  set -euo pipefail
  umask 077
  : "${MAINT_RECORD_DIR:?set a new private persistent record directory}"
  : "${MAINT_EXPECTED_REPLICAS:?set the healthy app replica count}"
  : "${MAINT_EXPECTED_KERNEL:?set the planned next kernel}"
  [[ "$MAINT_RECORD_DIR" == /* && ! -e "$MAINT_RECORD_DIR" ]]
  [[ "$MAINT_EXPECTED_REPLICAS" =~ ^[1-9][0-9]*$ ]]
  test -f "/boot/vmlinuz-$MAINT_EXPECTED_KERNEL"
  test -f "/boot/initrd.img-$MAINT_EXPECTED_KERNEL"
  systemctl is-enabled --quiet docker
  systemctl is-enabled --quiet demo-access-firewall.service
  systemctl is-active --quiet demo-access-firewall.service
  iptables -C INPUT -j DEMO-INPUT
  iptables -C DOCKER-USER -j DEMO-FORWARD
  ip6tables -C INPUT -j DEMO-INPUT
  ip6tables -C DOCKER-USER -j DEMO-FORWARD
  systemctl is-active --quiet docker
  maintenance_failed=$(systemctl --failed --no-legend --plain)
  test -z "$maintenance_failed"
  mkdir -m 700 "$MAINT_RECORD_DIR"
  git rev-parse HEAD > "$MAINT_RECORD_DIR/source"
  printf '%s\n' "$MAINT_EXPECTED_KERNEL" > "$MAINT_RECORD_DIR/kernel"
  printf '%s\n' "$MAINT_EXPECTED_REPLICAS" > "$MAINT_RECORD_DIR/replicas"
  maintenance_ids=$(docker compose -f docker-compose.yml ps -a -q app postgres redis)
  mapfile -t maintenance_health_ids <<< "$maintenance_ids"
  test "${#maintenance_health_ids[@]}" -eq "$((MAINT_EXPECTED_REPLICAS + 2))"
  for id in "${maintenance_health_ids[@]}"; do
    test "$(docker inspect --format '{{.State.Running}} {{.State.Health.Status}}' "$id")" = 'true healthy'
  done
  test "$(docker compose -f docker-compose.yml ps -a -q app | wc -l)" -eq "$MAINT_EXPECTED_REPLICAS"
  maintenance_app_ids=$(docker compose -f docker-compose.yml ps -a -q app)
  maintenance_app_images=$(for id in $maintenance_app_ids; do docker inspect --format '{{.Image}}' "$id"; done | sort -u)
  test "$(printf '%s\n' "$maintenance_app_images" | wc -l)" -eq 1
  for service in postgres redis certbot; do
    test "$(docker compose -f docker-compose.yml ps -a -q "$service" | wc -l)" -eq 1
  done
  test "$(docker inspect --format '{{.State.Running}}' "$(docker compose -f docker-compose.yml ps -a -q certbot)")" = true
  maintenance_ids=$(docker compose -f docker-compose.yml ps -a -q app postgres redis certbot)
  for id in $maintenance_ids; do
    docker inspect --format '{{.Id}} {{.Image}}' "$id"
  done | sort > "$MAINT_RECORD_DIR/images"
)
```

Keep the successful baseline directory path in the private maintenance record;
a failed capture is incomplete and must not be used. A maintenance restart uses existing
containers; `scripts/deploy.sh` pulls source, builds, migrates and recreates app
replicas, so it is a separate deployment procedure.

The operator must explicitly approve the named host, outage window, recovery
plan and restart after reviewing this inventory. Only inside that approved
window, with console access ready and no deployment or data migration running,
start the following monitor on a separate external machine with Node and this
checkout. Set the confirmed public HTTPS origin and a new private output path:

```bash
node scripts/maintenance-monitor.mjs https://your-domain.example /private/path/readiness.json
```

Wait for the private capture to show successful `/readyz` samples before issuing
the restart. Keep the monitor running through SSH reconnects and failed host
postflight attempts; it is independent of those commands. It records every probe
start/end time and failure, saves after each sample, and stops after 30 minutes
with a non-success outcome if recovery is not completed. If the capture misses
the restart, do not restart again just to measure it. Then, on the approved
host:

```bash
sudo systemctl reboot
```

After SSH returns, compare `uname -r` with the planned kernel, review boot
errors, and require the restart marker to be absent. Keep raw journal output
private and redact sensitive content before sharing it. If the marker is still
there, find out why instead of deleting it. From the same checkout, set
`MAINT_RECORD_DIR` to the successful baseline directory and `MAINT_BASE_URL` to
the confirmed public HTTPS origin. Docker can still be activating after SSH
returns, so wait for it before checking the existing containers. The following
checks fail on any failed unit, wrong kernel/source/image, missing container or
unhealthy dependency:

```bash
(
  set -euo pipefail
  umask 077
  : "${MAINT_RECORD_DIR:?set the successful baseline directory}"
  : "${MAINT_BASE_URL:?set the confirmed public HTTPS origin}"
  test -d "$MAINT_RECORD_DIR"
  test "$(uname -r)" = "$(cat "$MAINT_RECORD_DIR/kernel")"
  test "$(git rev-parse HEAD)" = "$(cat "$MAINT_RECORD_DIR/source")"
  MAINT_EXPECTED_REPLICAS=$(cat "$MAINT_RECORD_DIR/replicas")
  [[ "$MAINT_EXPECTED_REPLICAS" =~ ^[1-9][0-9]*$ ]]
  [[ "$MAINT_BASE_URL" == https://* ]]
  maintenance_deadline=$((SECONDS + 120))
  until systemctl is-active --quiet docker; do
    test "$SECONDS" -lt "$maintenance_deadline"
    sleep 2
  done
  systemctl is-enabled --quiet docker
  systemctl is-enabled --quiet demo-access-firewall.service
  systemctl is-active --quiet demo-access-firewall.service
  iptables -C INPUT -j DEMO-INPUT
  iptables -C DOCKER-USER -j DEMO-FORWARD
  ip6tables -C INPUT -j DEMO-INPUT
  ip6tables -C DOCKER-USER -j DEMO-FORWARD
  maintenance_failed=$(systemctl --failed --no-legend --plain)
  test -z "$maintenance_failed"
  journalctl -b -p err --no-pager
  test ! -e /var/run/reboot-required
  . scripts/compose-health.sh
  wait_for_app_health 180 "$MAINT_EXPECTED_REPLICAS" -f docker-compose.yml
  test "$(docker compose -f docker-compose.yml ps -a -q app | wc -l)" -eq "$MAINT_EXPECTED_REPLICAS"
  for service in postgres redis; do
    maintenance_ids=$(docker compose -f docker-compose.yml ps -a -q "$service")
    test -n "$maintenance_ids"
    mapfile -t maintenance_service_ids <<< "$maintenance_ids"
    test "${#maintenance_service_ids[@]}" -eq 1
    maintenance_deadline=$((SECONDS + 120))
    until test "$(docker inspect --format '{{.State.Running}} {{.State.Health.Status}}' "$maintenance_ids")" = 'true healthy'; do
      test "$SECONDS" -lt "$maintenance_deadline"
      sleep 2
    done
  done
  test "$(docker compose -f docker-compose.yml ps -a -q certbot | wc -l)" -eq 1
  test "$(docker inspect --format '{{.State.Running}}' "$(docker compose -f docker-compose.yml ps -a -q certbot)")" = true
  maintenance_ids=$(docker compose -f docker-compose.yml ps -a -q app postgres redis certbot)
  for id in $maintenance_ids; do
    docker inspect --format '{{.Id}} {{.Image}}' "$id"
  done | sort > "$MAINT_RECORD_DIR/images-after"
  cmp "$MAINT_RECORD_DIR/images" "$MAINT_RECORD_DIR/images-after"
  maintenance_failed=$(systemctl --failed --no-legend --plain)
  test -z "$maintenance_failed"
  curl --fail --silent --show-error --max-time 10 "$MAINT_BASE_URL/healthz"
  curl --fail --silent --show-error --max-time 10 "$MAINT_BASE_URL/readyz"
)
```

The subshell must exit successfully, and the boot journal must be reviewed,
before pressing Enter in the still-running external monitor. Enter runs
`scripts/deployment-smoke.mjs`; a failed smoke keeps readiness sampling active
and permits another Enter after investigation. A successful smoke and another
successful `/readyz` probe are both required to finish the capture.

The smoke requires `/healthz` and the homepage to return 200, validates TLS
using Node's normal certificate checks, then requires a valid `/ws` upgrade with
the matching Origin and Sec-WebSocket-Accept. It closes that socket immediately;
it does not verify application subscriptions or reach every replica. The local
container health/count checks cover replicas separately. Record the observed
kernel, cleared restart state, service health, image comparison and external
smoke results before ending the maintenance window. Report the capture's last
successful, first failed, last failed and first recovered probe timestamps.
Outage windows come from sampled probe starts, so they bound the outage rather
than time it exactly. A capture that was interrupted or hit its deadline does
not show recovery; report the missing period as missing instead of estimating
it.

If the host misses the agreed recovery deadline or boots the wrong kernel, use
the provider console and the recorded boot recovery procedure. Select the
previously working installed kernel when appropriate; preserve boot error
messages and reassess the update before another attempt. Do not remove kernels
or restore data speculatively. If the host boots but dependencies or the app do
not recover, inspect service/container logs first. An app-image rollback cannot
repair a failed kernel boot or restore a database. The automatic app rollback in
`scripts/deploy.sh` applies to its own deployment attempt; it is not invoked by
this restart and must not be used as an unattended host-recovery action.

---

## Host sampling

Use bounded, read-only observations for an on-demand review of the demo
deployment. Identify the host, observation window and private evidence location
before running commands. Record UTC start/end times, kernel, CPU count, RAM,
application image IDs and replica count with each window. Keep credentials,
peer addresses, board names and user content out of the evidence; do not export
environment files, full container inspection output or raw application logs.

Use available history first. When fresh measurements would answer a concrete
question, take a five-minute window and, when useful, a comparable window under
different traffic. Record aggregate traffic beside resource measurements. Only
call a window high or low traffic after comparing it with the other; the time of
day is not enough. If traffic is flat or absent, say so; do not generate load to
create a peak. Repeat a check when investigating a problem or after a
deployment, capacity, security or network change. A running collection timer
only means samples exist, not that anyone has read them.

When sysstat already collects periodic history, retain that history and use the
same instrument for later comparisons. On the host, extract the available daily
files with the original sample intervals into a private directory:

```bash
set -o pipefail
umask 077
report=$(mktemp -d "${TMPDIR:-/tmp}/host-sysstat.XXXXXXXX") || exit
failed=0
for file in /var/log/sysstat/sa[0-9][0-9]; do
  test -f "$file" || continue
  name=$(basename "$file")
  if sadf -j "$file" -- -u -r -q -d -n DEV,EDEV,TCP,ETCP > "$report/$name.json"; then
    printf '%s exit=0\n' "$name"
  else
    status=$?
    failed=1
    printf '%s exit=%s incomplete=%s\n' "$name" "$status" "$report/$name.json"
  fi
done
printf 'private_capture=%s\n' "$report"
test "$failed" -eq 0
```

Check the date inside each file before selecting the review period; daily file
names are reused each month. Leave out the current day when comparing completed
days. Reject incomplete files, keep the interval durations and weight aggregate
means by them. Compare matching interfaces and devices, and treat restarts and
counter resets separately. Take each day's traffic high and low from the
physical interface and keep every tied timestamp. A high sample in a quiet week
is not representative peak demand; if the traffic never shows a real peak, write
that down. Ten-minute history and five-minute live windows are separate series:
keep both and do not compare one against the other.

On the Linux host, from the deployment checkout, record this compact inventory
at the start and end of each window. Execute the commands individually in a
Bash shell with `set -o pipefail`; immediately after each command or pipeline,
append `printf 'exit=%s\n' "$?"` to the private capture before running the next
command. This includes each sampler and external check below. A numeric line
from a failed pipeline must not be treated as a valid sample.

```bash
set -o pipefail
date -u +%Y-%m-%dT%H:%M:%SZ
uname -r
nproc
uptime
free -m
df -h / /var/lib/docker
df -i / /var/lib/docker
docker compose -f docker-compose.yml ps --format json
docker compose -f docker-compose.yml ps -q app | xargs -r docker inspect --format '{{.Name}} {{.Image}} {{.State.StartedAt}} {{.RestartCount}}'
ss -Htan state established '( sport = :443 )' | wc -l
cat /proc/pressure/cpu /proc/pressure/memory /proc/pressure/io
cat /proc/net/dev
date -u +%Y-%m-%dT%H:%M:%SZ
```

Retain each command's exit status; unavailable counters and permission failures
are missing measurements, not zero values. `/proc/net/dev` contains interface
totals, not peer addresses. Compare byte, packet, error and drop deltas over the
recorded elapsed time, keeping interfaces separate and accounting for resets.
The headerless `ss` count includes all established HTTPS connections, not only
WebSockets or distinct people. Compare equivalent windows on the same topology;
do not use that count as a useful-work total. Linux [pressure counters](https://docs.kernel.org/accounting/psi.html)
report stall percentages over 10/60/300 seconds and cumulative microseconds;
compare cumulative deltas for the recorded window. Use CPU `some`, since
system-level CPU `full` is undefined and its compatibility zero is not evidence
of no contention.

During each window, run these bounded samplers in separate host terminals so
their timestamps overlap. `iostat` requires an existing sysstat installation;
record its absence rather than installing packages as part of observation.
Use the same command/exit-status capture in each terminal.

```bash
TZ=UTC vmstat -w -t 5 61
```

```bash
TZ=UTC iostat -xz -t 5 61
```

Discard the first vmstat/iostat report, which summarizes time since boot.
At the start, midpoint and end of the window, capture container usage and
aggregate connections with:

```bash
set -o pipefail
date -u +%Y-%m-%dT%H:%M:%SZ
docker compose -f docker-compose.yml ps -q app postgres redis | xargs -r docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}'
ss -Htan state established '( sport = :443 )' | wc -l
date -u +%Y-%m-%dT%H:%M:%SZ
```

CPU utilization, runnable/blocked work, swap activity and pressure counters
separate resource use from contention; device latency/queues and interface
error/drop deltas add storage and network context. Compare device utilization
with its actual capacity, and retain kernel/device error counts from available
host logs and counters. Write down which counters were unavailable. Low CPU or a
healthy container on its own does not mean the host is healthy.

`scripts/observe.sh` reads the deployed origin and scrape token from the first
running app replica. It connects over loopback, verifies TLS for the hostname
configured through `DOMAIN` and sends the token only to `/metrics`. It ignores
proxy settings and redirects. For a private CA, set `METRICS_CA_BUNDLE` to its
PEM bundle. Failed HTTP or TLS checks emit a diagnostic without credentials.

`scripts/observe.sh` remains a supplementary stress-run streamer. Its listener
metrics scrape can reach a different worker on each request under SO_REUSEPORT:
do not sum those samples or subtract successive counter values as fleet totals.
Use consistent per-worker collection with instance identity and reset handling
when calculating application rates. The host commands above do not scrape
application metrics or read credentials.

For an on-demand access and exposure check, record service states with
`systemctl --failed` and `systemctl is-active ssh docker unattended-upgrades`;
record installed/running kernel versions and `/var/run/reboot-required.pkgs`
when present. Inspect effective SSH authentication settings, privileged account
and authorized-key inventory, listening service bindings, host firewall policy
and the provider firewall policy through available authorized access. Keep only
policy decisions, aggregate counts and service bindings in the report; do not
export keys, login histories or raw logs. If a policy source cannot be reached,
record it as unknown instead of guessing. Compare allowed ports and identities
against the intended deployment, and make any changes as a separate step after
the check.

At each window's start and end, use an external workstation to run
`node scripts/deployment-smoke.mjs https://svelte-realtime-demo.lantean.io`
and check `/readyz` over HTTPS with normal certificate verification. Timestamp
the result and record failures alongside internal container readiness. The
smoke checks `/healthz`, the public page and the WebSocket upgrade; it opens a
short connection but does not create board data. Internal Unix-socket health
and the public TLS path are separate observations.

Keep the private report structured as: window metadata and traffic context;
per-resource utilization, saturation and errors; service/patch/access/exposure
state; external readiness; comparison with any matched window; missing data; and
what the review concluded. Store raw numeric samples alongside the summary so
the comparisons can be reproduced.

### Disk capacity checks

The operator running host builds or maintenance owns the capacity check. Check
weekly, before host builds and daily while a threshold is crossed. Record UTC
time, filesystem, used percentage, available bytes, inode usage and the command
exit statuses in a private maintenance record. Compare with the previous record;
a single reading is not a growth rate. Put the date of the next check in the
same record.

Planning starts at **75% used or less than 20 GiB available**. At **90% used or
less than 5 GiB available**, stop optional builds and investigate urgently.
These are review thresholds, not permission to delete data. The check below
prints the category and exits 1 for planning or 2 for urgent action:

```bash
bash scripts/host/check-disk-capacity.sh /
```

Attribute usage before proposing cleanup. These commands are read-only; run
with the privileges needed to read the directories and retain exit statuses:

```bash
docker system df -v
docker buildx du
sudo du -x -h --max-depth=1 /var/lib/containerd /var/lib/docker /var/log /root/.maintenance-backups
sudo journalctl --disk-usage
df -i /
```

Image and build-cache totals can share containerd snapshots, so do not add
reported reclaimable totals or promise that pruning one category frees their
sum. Propose separately approved cleanup with exact scope, retained rollback
images, backup retention and expected free-space range. Inspect the installed
`docker buildx prune --help` before choosing retention options; CLI flags differ
between versions. Include journal retention as a separate option. After any
approved cleanup, rerun the same measurements and record actual reclaimed space.

---

## Field performance collection and exports

`node scripts/field-performance.mjs export.json` validates a local aggregate
export and writes its summary to stdout. Use this format for origin-wide
hard-navigation measurements from the canonical demo origin. Keep soft
navigations, laboratory runs and generated traffic out of field exports; mark
all local fixtures as `datasetKind: "test"`.

Collection is disabled by default and requires an operator-approved deployment
and retention decision. Set `FIELD_PERFORMANCE_COLLECTION=1` at runtime; it
enables both the endpoint and the browser collector. The browser
uses native PerformanceObserver entries for LCP, INP and CLS and sends one
sample on pagehide or the first hidden transition. Redis retains only aggregate
counts and bucketed value distributions, for 32 days after the UTC day they
describe. No visitor or metric IDs, content, URLs, raw IPs or per-visit
timestamps are collected. Geography is always `unknown` until a trustworthy
classification source is configured. Collection across replicas shares the
same daily Redis aggregates.

`POST /api/field-performance` accepts JSON samples of at most 16 KiB and reads
no further than that, whatever length the request declares. Samples are
anonymous and unauthenticated: anyone can submit one, so an export describes
what was submitted, not what browsers measured. Values are counted in fixed
server-side histogram buckets, so a segment stores the same finite set of
counters however many distinct values arrive, and an export reads a fixed set
of keys and fields. An exported distribution's `value` is the inclusive upper
bound of its bucket. The good and poor thresholds for LCP (2500/4000 ms), INP
(200/500 ms) and CLS (0.1/0.25) are bucket bounds, so a p75 read from the
buckets rates a segment the same as the exact value would. All replicas share
the same limits of 120 samples per minute and 20,000 per UTC day; neither limit
reserves a share per sender, so one sender can spend the entire daily budget and
displace genuine samples until 00:00 UTC. A refused
sample receives HTTP 429 with the remaining seconds until the next UTC minute
or midnight. Redis time selects the window and determines the retry interval.
The daily reset takes precedence when both limits are reached.

`GET /api/field-performance?date=YYYY-MM-DD` returns that UTC day's raw
aggregate export and accepts the same `X-Scrape-Token` protection as
`/metrics`. Exports read the version 2 histogram namespace introduced with
collector 2.0.0. Dates with only version 1 aggregates return an
empty segment list. Each version 1 hash expires 32 days after its last write.
The existing offline validator summarizes either a downloaded export or a
local fixture. Production collection must remain off until its
deployment and retention are separately authorized.

The schema has exactly these top-level fields:

| Field | Meaning |
| --- | --- |
| `schemaVersion` | `1` |
| `datasetKind` | `field` or `test`; copied unchanged into the report |
| `collectorVersion` | Exact three-part version of the measurement library |
| `window` | UTC dates `start` inclusive and `end` exclusive, `YYYY-MM-DD` |
| `coverage` | Nonempty arrays `device`, `connection`, `geography` |
| `segments` | One aggregate per collected dimension combination, no duplicates |

Device values are `desktop`, `mobile`, `tablet`, `unknown`. Connection values are
effective-connection categories `slow-2g`, `2g`, `3g`, `4g`, `unknown`, not measured
bandwidth. Geography values are continents `africa`, `asia`, `europe`,
`north-america`, `south-america`, `oceania`, `unknown`. Declare the intended
coverage before collection; unsupported or unavailable classification belongs
in `unknown`, never in a guessed category. The summary includes the Cartesian
product of the declared dimensions. An absent segment has null counts and p75;
its absence does not mean zero visits. Coverage describes the declared matrix,
not every visitor or device outside it.

Each segment contains its `device`, `connection`, `geography`, `navigationCount`
and `metrics` object with `lcp`, `inp`, `cls`. Each metric contains
`eligibleCount`, `missingCount` and `distribution`, a strictly increasing array
of `{ "value": number, "count": positiveInteger }`. Count one final metric per
eligible navigation; repeated callback updates must replace the earlier value
before aggregation, never add another sample. INP eligibility requires an
interaction and browser support. Do not turn ineligible or unreported metrics
into zero. `navigationCount` counts only the source's collected navigation
population; it does not estimate all origin traffic. Per metric, distribution
counts plus `missingCount` must equal `eligibleCount`, which cannot exceed
`navigationCount`. The report preserves all four counts, including the derived
ineligible count.

LCP and INP values are milliseconds; CLS is a unitless score. The summary takes
the value at rank `ceil(0.75 * sampleCount)` in the weighted distribution. It
does not average segment percentiles or mix metrics. Fewer than 20 observed
samples withhold p75 as `insufficient-samples`; zero observations use
`no-samples`. The exported function `summarizeFieldPerformance` accepts a higher
`minimumSamples` value. This floor limits small-group metric disclosure; it
does not establish statistical confidence or anonymize an export by itself.

Keep input files private. Store only aggregated, independent metric frequency
tables: no URLs, board names, content, visitor/session/metric IDs, raw IPs,
per-visit timestamps, browser fingerprints or attribution nodes. Unknown fields
at every level are rejected. Distributions are omitted from summaries. Files
larger than 5 MiB, invalid dates/counts and unknown dimensions are rejected;
CLI errors never echo their contents. The parser validates structure and
arithmetic only: every result says `sourceAuthenticity: "unverified"`. Source
review must establish real traffic, eligibility, deduplication, collection
window and retention separately before calling a report a field baseline.

This complete input is a synthetic format example, not a field measurement:

```json
{
  "schemaVersion": 1,
  "datasetKind": "test",
  "collectorVersion": "6.1.1",
  "window": { "start": "2026-10-01", "end": "2026-10-08" },
  "coverage": { "device": ["desktop", "mobile"], "connection": ["unknown"], "geography": ["unknown"] },
  "segments": [{
    "device": "desktop", "connection": "unknown", "geography": "unknown",
    "navigationCount": 20,
    "metrics": {
      "lcp": { "eligibleCount": 20, "missingCount": 0, "distribution": [{ "value": 1000, "count": 20 }] },
      "inp": { "eligibleCount": 0, "missingCount": 0, "distribution": [] },
      "cls": { "eligibleCount": 20, "missingCount": 0, "distribution": [{ "value": 0, "count": 20 }] }
    }
  }]
}
```

The desktop p75 values are 1000 ms, null and 0; mobile remains uncollected.
Keep the original aggregate export with its collection methodology in the
operator's private evidence storage so the arithmetic can be reproduced.

## E2E tests

Start Docker before running `npm test` or any browser tier. Each run starts
disposable PostgreSQL and Redis containers even if your development server
uses existing services. After `npm ci`, install Playwright's matching Chromium
build. Repeat the install when Playwright changes. On Linux the system
dependencies may require administrator privileges.

```bash
npx playwright install --with-deps chromium
```

On Windows and macOS with system dependencies already installed, you can
use `npx playwright install chromium` instead.

The browser suite covers the following areas.

- Board CRUD, note operations (create, edit, drag, delete, color, z-order)
- Board settings (title, background), persistence across refresh
- FAB menu (tidy, rearrange by color, shuffle, group by author)
- Collaborative deletion undo: actor-scoped receipts, second-visitor convergence, reload, expiry and replay protection
- Multi-user realtime sync (two browser contexts)
- Presence and cursor overlay
- Activity ticker
- Identity system and theme toggle
- Input validation (empty/long titles, XSS, invalid slugs)
- WebSocket connection leak detection
- Performance metrics (TTFB, FCP, CLS, resource sizes)
- Mobile touch (drag, double-tap create, controls visible, responsive nav)
- One spec per demo page (every entry in the demo gallery above)
- 1000-user cursor stress test
- Presence-only destroyer (ramp to 10K, find the connection ceiling)
- Cursor destroyer (ramp with live cursor movement)

```bash
# Everyday verification: static checks, unit tests, build, then safe E2E
npm test

# Individual E2E tiers (each provisions isolated Postgres/Redis + local app)
npm run test:e2e:isolated
npm run test:e2e:cluster
npm run test:e2e:stress

# Real Redis boundaries in a disposable container (requires Docker)
npm run test:redis
npm run test:e2e:diagnostics
npm run test:e2e:destroyer

# Explicit expensive ladder: safe + cluster + stress + 10K destroyer
# Continues through failures and prints an aggregate result.
npm run test:all
```

CI runs the safe verification gate and the complete functional cluster tier as separate jobs on every push and pull request. The cluster job starts four replicas, fails on any assertion failure, and retains failed-test traces, screenshots, videos and the HTML report for 14 days as the `cluster-failure-evidence` artifact. Its timeout is 35 minutes.

Set `E2E_CLUSTER_REPLICAS=4` when running the cluster or diagnostics tier to start four isolated app processes (the default is two). The arena four-replica spec checks explicit interest-exit removals and re-entry on each process, using distinct loopback origins. It also checks that the received set stays bounded after panning. This exercises the shared Redis authority and relay topology; it does not emulate Linux SO_REUSEPORT socket distribution.

The normal target is always a dynamically allocated loopback port. The safe gate also starts a fresh, collection-enabled instance for the browser field-performance and HTTP contract tests. Run that stage alone with `npm run test:e2e:field`. Other `_*.spec.js` probes run only in the explicit diagnostics project, including probes whose filenames end in `.cluster.spec.js`. Select one with `npm run test:e2e:diagnostics -- _mp-cursor-trailing-probe.cluster.spec.js`; the harness supplies separate replica targets. Functional cluster assertions remain in the cluster gate, including `cluster-probe.spec.js` and `cluster-bugs-probe.spec.js`. To point a low-level Playwright command at a remote test environment, set both `BASE_URL` and `ALLOW_REMOTE_E2E=1`; without that opt-in the configuration refuses any non-loopback host. Never enable the opt-in for production.

### Qualifying packed library candidates

`npm run qualify` tests packed tarballs of `svelte-adapter-uws`, `svelte-adapter-uws-extensions` and `svelte-realtime` together, before any of them is published. It installs the three tarballs by path into a disposable copy of this app at its current commit, runs the scenarios below in that copy, and writes a JSON report that names the tarballs by their integrity. It publishes nothing, pushes nothing and links nothing: a linked package resolves `svelte` and `@sveltejs/kit` from its own `node_modules`, so the app would load both twice, and the tarball is what a registry would serve. It needs Docker, like the E2E tiers.

```bash
npm run qualify -- ../candidates/candidates.json

# The same command with its options
node scripts/qualify-candidates.mjs <candidates.json> [--scenario <name>]... [--report <file>] [--keep]
```

The candidates file lists each of the three packages once, in any order:

```json
{
  "schemaVersion": 1,
  "packages": [
    {
      "name": "svelte-adapter-uws",
      "version": "0.6.0-next.98",
      "commit": "<40 hex>",
      "tarball": "svelte-adapter-uws-0.6.0-next.98.tgz",
      "integrity": "sha512-<base64>",
      "shasum": "<40 hex sha1>"
    }
  ]
}
```

A `tarball` path is relative to the candidates file. Before anything is installed, the command recomputes each tarball's sha512 and sha1 and reads the `package.json` inside it. A digest, name or version that differs from the entry, a missing, repeated or other package, a malformed field, or a `schemaVersion` other than 1 ends the run with exit code 2 and a message naming the field. Keys the command does not use are ignored.

The copy holds the tracked files of the commit `HEAD` names when the run starts. That id is read once: the report carries it and the copy is exported by it, so a branch that moves while the run prepares changes neither. The copy is made in the OS temp directory as `srd-qualify-<pid>-<timestamp>`, outside every checkout, so a package the candidates fail to declare cannot be found in a `node_modules` above it; the run stops if the temp directory has one above it. Uncommitted changes are not part of the copy; the report says `demo.dirty: true` when there were any. After `npm ci`, one `npm install` puts in all three tarballs, so the ranges they declare on each other resolve against the candidates. Both installs run package lifecycle/install scripts from the lockfile and candidate tarballs inside the disposable copy, so only qualify candidates you trust to execute. Scenarios run only if `node_modules` then holds each candidate at its version and the copy's `package-lock.json` records each candidate's sha512.

| Scenario | What runs |
|---|---|
| `unit` | `npm run test:unit` |
| `integration` | `npm run test:integration` |
| `crud` | Main-tier specs for board and note operations, realtime sync, deletion undo, todos and pagination (`board`, `board-settings`, `note-operations`, `note-color-selection`, `realtime-sync`, `undo-redo`, `demos-todos-rollback`, `demos-pagination`) |
| `presence` | Main-tier specs for board presence and its roster, lobbies, multiplayer and chat room occupancy: `board-presence.redis`, `demos-lobbies`, `demos-multiplayer`, `demos-chat` |
| `cursors` | Main-tier specs for board cursors: `presence-cursors`, `board-participation`, `board` |
| `clustered-smooth` | Cluster specs of the demos built on smoothed entity state, on four replicas: `demos-shooter.cluster`, `demos-arena.cluster`, `demos-arena-four.cluster` |
| `e2e-main` | The whole main tier |
| `e2e-cluster` | The whole cluster tier, on four replicas |

Each name in the table is a file `test/e2e/<name>.spec.js`. All scenarios run by default, in this order, and a failure does not stop the ones after it. `--scenario <name>` selects one and can be repeated. The E2E scenarios go through the same harness as the tier commands above. When a focused set and its whole tier are both selected, as in the default run, the tier runs once and the set's result is read from that run; the report marks such a scenario with `derivedFrom`.

The report is written to `qualification-report.json` in the current directory, or to `--report <file>`. It carries `ok`, the demo commit, the Node, kit, svelte and vite versions, the candidates with their integrities, and per scenario a `status`, the `passed`, `failed` and `skipped` counts, `failedTitles`, and the first line of each failure. Test results are read from the runners' own reports (Playwright's JSON reporter, the Node test runner's TAP output), not from terminal text. A scenario is `passed` or `failed` when its tests ran, and `error` when it produced no result to judge: the runner ended before reporting, no test was executed, a listed spec file reported no test, or tests never ran. `skipped` counts every test that did not run; when some of them were meant to, because the run stopped early or an earlier test in their serial group failed, `detail` says how many. `durationMs` is the wall time of a scenario's own run, and the summed time of its tests when the result is read from another run. `ok` is true, and the exit code 0, only when every selected scenario passed. Once the command-line options are parsed and `--report` is verified to be a regular file path (not a directory or special file), any earlier report at that path is removed before scenario names, the candidates file, and tarballs are validated.

An unknown option, missing flag value, or missing or extra positional argument exits 2 before the command has settled on its report path, so existing files stay in place. After the options parse, an invalid scenario name, unreadable candidates file, or invalid tarball fails after the earlier report is removed. If the command cannot remove the target report, it exits 2 and leaves it in place. Check the exit code before reading the report.

The copy is removed after a run in which everything passed. A failed run (including an install or setup failure) or a run with `--keep` keeps its disposable copy marked with `.qualify-keep` and prints its path, leaving it on disk until removed manually. Its `qualify-results/` holds each runner's report and, for an E2E run with failures, the traces, screenshots and videos of the failed tests in `<scenario>-artifacts/`. A copy left behind by a run that was killed is removed by the next run; `SIGINT`, `SIGTERM` and `SIGHUP` stop the running child process group (forwarding `SIGHUP` as `SIGTERM` so harnesses still run cleanup) and remove the copy unless `--keep` was set.

`npm run siblings` installs the committed heads of the three packages' sibling checkouts as packed tarballs over the pinned versions. It leaves `package.json` and `package-lock.json` untouched, and `npm ci` goes back to the pinned versions. `npm run siblings -- --status` shows which version of each package is installed, and `npm run siblings -- --cut-only` packs them without installing and prints the tarball paths for a candidates file.

---

## Session admission

Each minute the deployment can issue up to 600 new identity cookies, including up to 120 per source, within 10,000 retained session slots. At most 3,000 sessions can remain unconfirmed across the deployment, with 120 unconfirmed and 1,000 retained per source. Session expiry advances with returning visits as described above. Existing cookies refresh their own sessions independently of new-issuance limits. Anonymous WebSocket reconnects use the same source across workers. IPv6 addresses share a /64. Redis stores keyed digests and creates the shared HMAC key on first use. Each new connection or cookie issuance reads the current key. Replacing it starts new anonymous buckets on subsequent connections.

The public deployment binds to IPv4 and publishes no AAAA record. The current /64 grouping assumes that IPv4-only ingress. Revisit the source prefix policy before binding an IPv6 or dual-stack address or adding AAAA DNS. An IPv6 ingress may need a broader bucket such as /48 to group address rotation across routed subnets.

The RPC limiter checks the visitor's 100-action budget before spending from the network's shared 800-action budget per 10 seconds. Cookie-backed and temporary visitors on the same address share the network budget across replicas and tenants. Per-frame cursor moves, note drags, and document transport are exempt. Existing replicas enforce the network allowance after they upgrade.

During a rolling deploy, an upgraded cron leader reads watcher counts from upgraded workers. Leaderboard tabs on older workers may wait for a view update until those workers drain. A leader can also pause a firehose when a remote count expires while its Redis subscription reconnects. A worker that loses the cron lease stops producing events.

HTTP and WebSocket admission use the adapter's client address. Configure `TRUSTED_PROXIES` when using `ADDRESS_HEADER` or `PROXY_PROTOCOL`. Without a trusted proxy allowlist, forwarded visitors share one source bucket and a worker can admit only 80 live sockets total. The `/metrics` endpoint exposes `demo_identity_sessions`, `demo_identity_sessions_unconfirmed`, and `demo_identity_session_issuance_total` by result. Every replica reports the same Redis totals, so aggregate across replicas with `max` or read one replica. Session admission uses single-node Redis 7 scripts without hash tags. Existing 30-day sessions retain that lifetime, including sessions that older replicas confirm during a rolling deploy.

## Environment variables

Use [dev.env.example](dev.env.example) for a local server and
[.env.example](.env.example) for [Compose](#deploy-with-docker-compose).
Compose reads the project's `.env` for substitution. Only variables listed in
a service's `environment` reach that service. Exported shell variables override
the file. Keep passwords URL-safe because Compose embeds them in connection
strings.

### Production settings

Compose requires the first four values. Set the privacy secret as well
before serving visitors. A development fallback can pass a startup check
and still expose the secret to anyone who can read the repository.

| Variable | Use |
|---|---|
| `DOMAIN` | Hostname for TLS certificate paths and the public origin. |
| `POSTGRES_PASSWORD` | Superuser password for first initialization and maintenance. |
| `STICKYNOTES_APP_PASSWORD` | Password for the `stickynotes_app` role shared by the app and migrator. Changing either password in `.env` alone does not update an existing database. |
| `DEMO_NEWS_WEBHOOK_SECRET` | Inbound newsroom HMAC key. A production server refuses to start without it. |
| `DEMO_PRIVACY_SECRET` | Shared random key for the privacy demo's noise. Use the same key on every replica. |

### Optional services and access

| Variable | Default | Use |
|---|---|---|
| `DEMO_OUTBOUND_WEBHOOK_SECRET` | Dev fallback | Signing key shared by the outbound demo and its sink. Replace in production. |
| `ROOMS_CODE_SECRET` | Dev fallback | Lobby share code secret. Replace in production. |
| `REDIS_PASSWORD` | Unset | Enables Redis password authentication for the server, app and health check. Recommended beyond one trusted host. |
| `METRICS_SCRAPE_TOKEN` | Unset | Require a matching `X-Scrape-Token` for `/metrics` and enabled field exports. Recommended for public deployments. |
| `ADMIN_TOKEN` | Unset | Bearer token for the [admin plane](#admin-plane-and-probes). Unset denies all admin requests. |
| `FIELD_PERFORMANCE_COLLECTION` | Off | Set to `1` only after approving [collection](#field-performance-collection-and-exports) and the 32-day retention period. |
| `ALLOWED_ORIGINS` | Unset | Comma-separated full origins for multiple names, including the primary origin. Rebuild the app for WebSocket policy changes. For HTTP Host checks also supply the list at runtime. Compose passes it only as a build argument. |
| `WS_ALLOW_ORIGINLESS` | Unset | Set to `1` only for clients that need WebSocket access without an Origin header. |
| `WS_DEBUG` | `0` | Set to `1` for temporary WebSocket diagnostics. Refusal logs can include client addresses. |

### Deployment and operations

| Variable | Default | Use |
|---|---|---|
| `APP_IMAGE` | `svelte-realtime-demo-app:local` | Compose image for app and migrator. A successful `deploy.sh` records the revision tag in `.env`. |
| `APP_REPLICAS` | `4` | Positive app process count. Set `APP_REPLICAS=6 ./scripts/deploy.sh` to deploy six and retain the count in `.env`. |
| `DEPLOY_TIMEOUT_SECONDS` | `180` | Shell setting for replica health and rollback waits. |
| `DEPLOY_BASE_URL` | `https://<DOMAIN>` | Shell setting for the external HTTP and WebSocket smoke checks. |
| `DEPLOY_SMOKE_TIMEOUT_MS` | `10000` | Per-probe timeout when running the smoke script with host Node. |
| `SSL_WATCH` | `0` | Leave off for host networking with `SO_REUSEPORT`. The entrypoint handles renewal by restarting the replicas. |
| `CERT_RELOAD_POLL_SECONDS` | `30` | Interval between certificate and key fingerprint checks. The new pair must be stable for two polls. |
| `CERT_RELOAD_JITTER_MAX_SECONDS` | `30` | Upper bound on the random delay before a replica restarts on renewal. |
| `CERT_SERVE_TIMEOUT_SECONDS` | `150` | Certbot's wait for the public TLS endpoint to serve the renewed certificate. |
| `DATABASE_POOL_MAX` | `10` | Maximum PostgreSQL connections per app process. Four replicas can use 40 connections. |
| `DATABASE_CONNECT_TIMEOUT_MS` | `2000` | PostgreSQL connection wait in milliseconds. |
| `REDIS_SESSION_TIMEOUT_MS` | `1000` | Per-operation identity store timeout in milliseconds. |
| `READINESS_TIMEOUT_MS` | `2500` | Time budget per dependency in milliseconds for readiness checks. |
| `CURSOR_THROTTLE_MS` | `8` | Per-connection cursor throttle in milliseconds. |
| `CURSOR_TOPIC_THROTTLE_MS` | `8` | Per-topic cursor interval in milliseconds. Tune both intervals together. |

### Server and build settings

Compose sets the connection strings, production mode, bind address, port,
origin and TLS paths itself. The other runtime overrides below need an
explicit service environment entry to take effect in a container.

| Variable | Direct server default | Use |
|---|---|---|
| `DATABASE_URL` | Unset | PostgreSQL connection string (tested on 17). With no URL, boards use an in-memory store. |
| `REDIS_URL` | `redis://localhost:6379` for the client | Redis 7.4+ or Valkey 9.0+ for sessions, pub/sub, presence, cursors and rate limiting. Set explicitly for the health check and job fence. The local template uses port 6380. |
| `NODE_ENV` | Unset | Use `production` for the built server to turn off development diagnostics. |
| `HOST` | `0.0.0.0` | Server bind address. |
| `PORT` | `3000` | Server port. Compose uses `443`. |
| `ORIGIN` | Unset | Public origin such as `https://example.com`. Compose derives it from `DOMAIN`. With a declared origin, an unrecognized HTTP Host returns 400 (loopback allowed), a foreign WebSocket Origin returns 403 and a missing Origin returns 401 by default. |
| `SSL_CERT`, `SSL_KEY` | Unset | TLS chain and private key paths. Compose mounts the Let's Encrypt volume read-only. |
| `LOCAL_HEALTH_SOCKET` | Unset | Per-replica Unix health socket. The image sets `/tmp/svelte-realtime-health.sock`. |
| `HEAP_SNAPSHOT_DIR` | OS temp directory | Writable directory for private heap snapshots requested with `SIGUSR2`. |
| `CURSOR_MAX_MOVERS` | `1024` | Positive limit on movers per topic per tick on each instance. |
| `DEMO_PURGE_INTERVAL_MIN` | `30` | General demo cleanup period in minutes. Use a divisor of 60 or `0` to disable. |
| `DEMO_UPLOAD_PURGE_INTERVAL_MIN` | `5` | Upload cleanup period in minutes, with the same allowed values. |
| `BUILD_OUT_DIR` | `build` | Build-time output directory. The E2E harness isolates concurrent builds here. |

`DEMO_WS_SOURCE_CONNECTIONS` is a build constant, fixed at 80 sockets per
source per worker in shipped builds. Setting it in `.env` has no effect.

---

## Project structure

```text
migrations/                         -- Ordered, checksummed SQL
scripts/                            -- Build, migration, deployment and test runners
└── host/                           -- Firewall, disk capacity and backup verification
src/
├── app.css                         -- Tailwind and DaisyUI setup
├── app.html                        -- HTML shell
├── env.js                          -- SvelteKit environment variables
├── hooks.server.js                 -- Host check, response headers and error handling
├── hooks.ws.js                     -- Identity, origin policy and WebSocket lifecycle
├── lib/
│   ├── client/                     -- Cursor overlay and deletion undo
│   ├── components/                 -- Shared Svelte components
│   ├── configure-app.js            -- Realtime client options
│   ├── demo-catalog.js             -- Demo navigation and descriptions
│   └── server/
│       ├── db.js                   -- PostgreSQL and in-memory board stores
│       ├── identity-session.js      -- Visitor sessions
│       ├── redis.js                -- Presence, cursors, pub/sub and coordinators
│       ├── tasks.js                -- Durable job runner
│       └── topics.js               -- Realtime topic names
├── live/
│   ├── _purge.js                   -- Scheduled demo cleanup
│   ├── boards.js                   -- Board list and operations
│   ├── boards/                     -- Notes, activity, settings and cursors
│   ├── demos/                      -- Demo handlers and shared simulation code
│   ├── gallery.js                  -- Presence counts and push recipients
│   └── visitor.js                  -- Connected visitor profile
└── routes/
    ├── +layout.server.js           -- Session cookie and visitor profile
    ├── +layout.svelte              -- Navigation and connection status
    ├── +page.svelte                -- Board list and searchable demo catalog
    ├── api/demos/                  -- Webhooks and session switches
    ├── api/field-performance/      -- Optional measurements and exports
    ├── board/[slug]/               -- Sticky notes board
    ├── demos/                      -- Demo pages and shared sidebar
    ├── healthz/                    -- Dependency health
    └── metrics/                    -- Prometheus metrics
static/                             -- Browser assets
test/
├── e2e/                            -- Playwright browser and cluster tests
├── fixtures/                       -- Test inputs
├── helpers/                        -- Shared test utilities
├── host/                           -- Python tests for host operations
├── integration/                    -- PostgreSQL integration tests
├── redis/                          -- Redis integration tests
└── unit/                           -- Node unit tests
```

---

## Admin plane and probes

- `/healthz` checks PostgreSQL and Redis. It also reports the Jobs schema
  status without gating readiness on it. The adapter's built-in health route is disabled
  (`healthCheckPath: false` in `kit.config.js`) so it cannot shadow it.
- `/readyz` is the adapter's readiness probe. The maintenance restart checks it
  separately; deployment and Compose healthchecks gate on `/healthz`.
- `/__realtime/*` is the fail-closed admin plane (introspect snapshot, DLQ
  inspect + replay, lifeline metrics). Requests need `Authorization: Bearer
  $ADMIN_TOKEN`; with `ADMIN_TOKEN` unset every request is denied. The
  `/demos/ops` page renders the same introspect snapshot over the socket.

---

## Database

The canonical schema is the ordered, checksummed SQL under `migrations/`.
It contains the `board` and `note` application tables, the durable jobs-demo
tables, validation-mirroring constraints, measured query indexes, and the
auto-archive function. `scripts/migrate.mjs` serializes migration runners and
records applied checksums in `schema_migration`.

Once older workers have drained, the jobs demo keeps receipts for 10 minutes
through both manual clears and scheduled cleanup.
New submissions have a shared allowance of 2,048 across the deployment and
128 per network source. A visitor with a session cookie can reserve 32 per tenant scope.
Visitors without a session cookie share 32 per source and can check receipts
while their connection stays open. At capacity, existing receipts remain
available and new submissions receive a `FULL` response. PostgreSQL holds an
unused submission permit for 30 seconds. When the receipt commits, its
allowance stays charged for 10 minutes. The allowance ledger retains the
receipt scope, a keyed address digest and, for cookie-backed sessions, a
digest derived from the session token and tenant. Forget me erases jobs and
receipts. That erasure leaves the network allowance in place. Expired records
are removed by the next committed admission check or scheduled cleanup.
A busy refusal before the database check leaves them in place. Cleanup runs
every 30 minutes by default and can be disabled.

A worker caps concurrent job admission checks at one per network and half
its database pool overall, rounded down with a minimum of one connection.
Requests beyond that limit can retry with the same submission key. Older
workers do not enforce the network allowance. After rolling back to old
cleanup code, a live receipt can disappear and a same-key retry can enqueue
the job again.

---

## How identity works

No login. Every visitor gets a random two-word name (like "Cosmic Penguin")
and a random color. An opaque 128-bit session id is held in a `Secure`,
`SameSite=Lax`, `HttpOnly` cookie. The Redis record lasts five minutes until the
cookie returns. Continued use increases its sliding expiry from one hour to
one day, then to 30 days. Browsers attach the cookie without exposing the bearer
token to client JavaScript. When a session cannot be stored, the page identifies
the visitor as temporary. Cookie-less board and chat connections share allowances
with other visitors on their network.

900 possible name combinations (30 adjectives x 30 nouns). Collisions are harmless -- names are for display only, the UUID is what matters.

---

## How realtime works

1. Client opens the page -- SvelteKit renders HTML server-side
2. Client JS boots -- WebSocket connects via `svelte-adapter-uws`
3. Client subscribes to live streams (`notes`, `settings`, `activity`) -- gets initial data + events
4. User does something (creates a note, drags, edits) -- calls a `live()` RPC over WebSocket
5. Server validates input, writes to Postgres, publishes an event to the topic
6. All subscribed clients receive the event and update their local store
7. Svelte reactivity re-renders the changed parts of the UI

Cursors bypass the database. Positions go through Redis pub/sub and are rendered on a Canvas 2D overlay.

Board cleanup runs as a `live.cron()` job every minute. It queries for boards where `last_activity` is older than 1 hour, deletes them, and publishes `deleted` events so all home page viewers see the board disappear.

---

## License

MIT
