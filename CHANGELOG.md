# Changelog

All notable changes to `svelte-realtime-demo` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Before upgrading

1. Back up PostgreSQL and Redis. Check the [runtime requirements](README.md#run-it-locally) and [production secrets](docs/configuration.md#production-settings). Keep existing secrets stable across replicas.
2. Run the [database migrations](migrations/README.md) through 013 before replacing workers. The deployment script runs them for you. Rolling back an image leaves the newer schema in place.
3. Stop every old worker before introducing ordered alarms, versioned idempotency results or [one-second News and Top K updates](docs/deployment.md#news-and-top-k). Replace the workers together on rollback too. Check the [upgrade notes](docs/deployment.md#before-upgrading) before retrying failed alarms.
4. For a manual rollout, start [trace reconciliation](docs/deployment.md#trace-accounting) before replacing workers and finish it after the old writers drain. The deployment script performs both steps.
5. Check every replica's `/healthz` and confirm [chat inventory](docs/deployment.md#chat-reservations) has completed. Sends and room creation can return `CHAT_CHECKING` during the recount. Older writers can leave inflated charges until the next inventory.

### Added

- Each demo has its own page title, description and link preview. The sitemap lists the public demo pages.
- The `main` and `isolated` browser test suites now support Firefox, WebKit and Microsoft Edge via `E2E_BROWSER`, with CI smoke checks in Firefox and WebKit on every push and full nightly runs in all three browsers.
- Checkout pauses affected buttons during a storage outage. A polite status message explains why, keeps one retry time and announces recovery without moving focus.
- The [demo gallery](docs/gallery.md) links to examples of shared editing, orders, jobs, presence, replay and privacy.
- The Jobs demo recovers a submission receipt after a lost response and keeps it for ten minutes.
- The navbar shows when a visitor has a temporary identity and explains how to restore a saved session.
- The Ops dashboard identifies the replica reporting its counters and explains background publication.
- The [deployment guide](docs/deployment.md) covers image recovery, replica counts and custom environment files.
- The [host guide](docs/operations.md) covers timed firewall rollback, backup restoration and maintenance checks.

### Changed

- Kanban and the shared editor start fresh daily at 02:00 UTC, at 448 KiB of retained state or at 7 KiB of sync history. Open tabs switch automatically. The [document limits](docs/limits.md#collaborative-documents) include a shared network allowance. [Replace all workers together](docs/deployment.md#shared-documents) when upgrading.
- Top K and News publish one update per active second. Each leaderboard still counts individual views, and News preserves the order of views when replacing older entries.
- The optional browser performance collector sends measurements without cookies or a referrer. Version 2.1 groups layout shifts into sessions, ranks interactions and keeps its test data separate from earlier histograms.
- The demo now uses SvelteKit 3 and Vite 8. The Docker image runs Node 22 on Debian trixie.
- The app pins `svelte-adapter-uws` next.99, `svelte-adapter-uws-extensions` next.66 and `svelte-realtime` next.93.
- The home page receives aggregate visitor counts and shares one subscription for board occupancy.
- Shared resets ask for confirmation on the page. Checkout, Todos, Jobs and the shared editor also tell other visitors who cleared them.
- Boards draw nearby notes while keeping the active editor and drag mounted.
- News, Top K and Jobs pause periodic simulation or refresh work when the fleet has no viewers.
- The protected example board reserves space for other networks by limiting each address to 96 notes and 128 KiB.
- Chat tracks retained room and message capacity across replicas. Passive renewal follows the opening network.
- The [resource reference](docs/limits.md) describes the visitor, network and fleet limits for new sessions, RPCs and stored data.
- Dragging a note sends only its position to other viewers and no longer fills the board's replay history. Saved positions follow every 100 ms and when the note is dropped.
- Board cursors skip unchanged positions, send each viewer only the cursors near its view, and skip viewers whose connection is backed up.
- Visitors joining a board while someone drags a note load it from the shared snapshot instead of reading the board again, and still see the note where it is being dragged.

### Fixed

- Board titles and note contents containing a NUL character are refused with a validation error instead of failing in the database.
- Force takeover on `/demos/jobs` answers a task id that is not a UUID with a validation error before it reaches the task runner.
- Reconnect board presence and cursors after temporary admission or attachment failures, respecting the server's retry delay.
- Board reconnects wait for the fresh notes subscription before loading cursors and the visitor count, avoiding a second request during the snapshot cooldown.
- Pressure and auction feedback now uses persistent status regions. Bid fields, the latency slider and progress indicators identify what they control or measure.
- Board loading errors offer a retry after the server delay. Returning to a running Chaos demo on the same worker restores the first 60 decisions. Stopping that run unlocks the other tabs watching it.
- The lobby owner action now says it clears the feed. Everyone stays at the table.
- The Pressure shed log lists the newest decision first, both on load and as new decisions arrive.
- Outbound webhooks shows when refreshing receipts or the dead-letter list fails. After a failing order it polls every second for at most 30 seconds.
- An unanswered notification stays in the inbox marked Expired once its reply window closes, and its Got it button is disabled.
- Pausing the replay demo keeps events arriving at the server until the last visitor leaves, even when the pause lasts longer than the replay history.
- WebKit browser tests wait for the editor to finish focusing before scrolling away. Delayed input checks use timestamps recorded in the page.
- The container readiness check now probes every active worker, even if a previous server left a socket behind. A worker that starts draining during a database check returns 503.
- A slow board query can no longer replace newer notes or bring back a deleted board in the presence cache.
- The narrow phone navbar now shows the logo alone below 420 px so the connection button no longer overlaps the "Demo" label.
- Chat and lobby room handlers validate room and table identifiers on the server before storing or publishing, and chat cleanup removes invalid stored room names without publishing to them.
- The replay badge now identifies rows read from the buffer without comparing browser and server clocks.
- Pausing the replay demo includes rows the browser received just before the next paint. The last visible row now matches the resume cursor. The page explains the replay tag and stops its timer when you leave.
- The replay demo keeps a tick whose Redis reply was lost and sends it before the next tick. Each tenant must have a stored copy before the next row is allocated. An incomplete durable range now reloads the recent window.
- Binary edits in the shared editor and Kanban count toward the same visitor byte limit as JSON edits.
- Counter resume marks a shared reset even if a browser receives the next tick before it can paint. Delayed ticks from before a reset no longer overwrite the new count. An unconfirmed reset keeps the local history and shows a warning. Replace all workers together and reload open tabs when updating or rolling back.
- The privacy demo shows a protected value only when that snapshot confirms its release. The round countdown and contributor count no longer affect that decision.
- A tab that loses the final Forget me reply reports an unconfirmed result, even if the session has ended.
- Rechecking a coupon across a reset now reports a new claim when it uses the next sale's pool.
- Board snapshots refresh when another replica sends an older layout late. Layouts preserve creation order even when the clock moves backwards.
- An auction preview with 50 bidders stays stable across presence renewals. A departure still makes room for another visitor.
- Typing after a shared clear keeps the attribution visible for its full reading time. Kanban keeps a submitted undo available if the server refuses it late.
- Forget me now tells visitors which records the serving replica can confirm and when a retry needs the same connection. Other tabs report session closure without claiming erasure succeeded.
- Coupon badges and pool counts reflect resets even if the pool subscription was interrupted.
- Rearranging up to 384 notes saves pending drags and sends one position update per scope. Reload older tabs when prompted for protocol version 3.
- The initial gallery count and bidder list include new arrivals even when a previous visitor is still leaving.
- Auctions check the online list when a seller lists a lot. Sellers see when the list changed or invitations went unanswered. Temporarily unavailable lists retry on the same connection.
- The shared editor credits a clear when a peer receives the matching text deletion. A refused clear leaves the text and notices unchanged.
- Kanban removes the undo action for a refused deletion, keeps other undo actions through the cooldown and lets you retry a refused restore.
- Flash sales shows a notice and retries product, coupon and recent sale subscriptions after temporary refusals.
- Checkout refreshes storage availability on reconnect so a missed recovery no longer leaves orders disabled.
- The navbar shows the visitor's name and color on first paint and keeps them through reconnects. A different identity confirmed by the socket replaces the displayed name. The order byline and scratchpad posting wait for confirmation.
- A refused sync of an unchanged document no longer triggers a loop of repeated reloads.
- When the editor starts fresh, selections from the old text disappear for everyone. A failed initial sync no longer blocks the replacement document.
- Flash sales retries a refused coupon lookup and explains a reply from an earlier sale. Shared reset controls explain when other visitors cannot see who acted. Offline confirmations stay open through failed reconnect attempts.
- Joining a board while note updates are in transit no longer makes other viewers reload the board when those updates arrive in order.
- After a board reload, delayed updates from an older replay history can no longer overwrite the refreshed notes.
- Checkout explains why actions are paused and waits for a confirmed visitor. A refused count shows as unavailable while the page retries. Other pages announce storage recovery without suggesting that all live updates have resumed.
- Notifications distinguish an unavailable recipient list from an empty one. The list and both auction feeds recover after temporary refusals. An auction still reaches the other bidders if someone leaves while the seller lists it.
- Cluster cron uses the shared sequence to identify the latest tick and its publisher even when worker clocks disagree.
- Starting the dev server no longer changes a committed file or prints a SvelteKit deprecation warning, and the console states how long the first page can take.
- Chat and checkout now send five distinct requests when you choose Retry x5. The requests share one idempotency key and the controls stay locked until all five settle.
- Counter resume now explains that reset changes everyone's count and clears only the current visitor's ledger.
- Rollback checks now wait for the app to listen within the same timeout used for the page and WebSocket upgrade.
- A failed SvelteKit sync now stops installation. Docker dependency layers skip the app hook until source files are available.
- Board visitors receive one roster heartbeat instead of repeats for notes, settings and activity.
- Compose preserves the configured origin policy when either the app or the migration service builds the shared image. The build no longer needs a webhook secret argument.
- Board and note RPCs require lowercase UUIDs so each row has a single lock, topic and cache key.
- The activity ticker keeps its entries when a visitor in another tenant edits the board on a different worker.
- Note changes reach each replay log in board order before the next write, including in memory.
- An in-memory board rechecks the author's session before saving a queued note.
- Editing a note keeps positions saved on other replicas. Arranging notes preserves concurrent drags without rewriting settled positions.
- Undo preserves display order on large historic boards.
- PostgreSQL connections lost during delivery are retired safely.
- The guestbook keeps the composer in place while reconnecting and hides the author until the socket confirms it.
- A remote cursor returns when a visitor moves after holding still.
- Arranging a board keeps a note that another visitor creates at the same time.
- Deletion undo restores a note once, including after reload, without replacing an existing note.
- Auction bidders see confirmation only after the server records the bid.
- Demo bylines use the identity confirmed on the current socket.
- The erasure page refuses to act on a different visitor after reconnect and provides a reload option.
- A refused collaborative edit refreshes only the affected document, preserving unrelated drafts and undo actions.
- Mobile visitors can select each note color without neighboring buttons intercepting the click.
- The pressure display marks stale readings during descriptor exhaustion and resumes fresh readings after recovery.
- Deployments and maintenance commands retain the selected image, replica count and environment.

### Security

- Every worker requires strict subscription authorization at startup.
- A network address shares connection and RPC limits across visitors. Use the [proxy settings](docs/limits.md#network-and-websocket-admission) to keep client addresses distinct.
- Collaborative documents enforce update, retained-state and write-rate limits. Repeated document syncs consume the ordinary RPC allowance.
- The local metrics sampler checks the deployment hostname over TLS and keeps credentials on the loopback connection.
- Presence failures and malformed socket messages include correlation identifiers without logging visitor payloads.

See the [detailed development notes](docs/development-history.md) and
[testing history](docs/development-history.md#testing-and-tooling) for individual changes during the prerelease.

---

## [0.6.0-next.0] - 2026-07-13

### Added

- **15 new demo pages - the gallery grows from 19 to 34, covering the full 0.6 primitive surface.** Each demo is one module in `src/live/demos/`, one page in `src/routes/demos/`, and one Playwright spec in `test/e2e/`: `collab-editor` (CRDT-anchored selections vs raw offsets on one shared `live.doc`), `multiplayer` (full-surface room: cursors, advisory locks, typing, reactions), `kanban` (shared CRDT board, zero RPC handlers), `offline` (IndexedDB-persisted mutation queue + idempotent replay), `arena` (`live.smooth({ interest })` area-of-interest culling with LOD bands), `shooter` (`live.smooth({ hitTest })` lag-compensated hits with a latency slider), `lobbies` (`live.room` browser with `meta`, ownership succession, and `shortCodes()`), `tenants` (`realtime({ tenant })` strict per-connection isolation), `flags` (`live.flag` cluster-replayed feature flags), `alarms` (Redis-durable `ctx.setAlarm` one-shots that survive restarts), `forget` (`live.forget` erasure with a per-surface audit), `privacy` (`live.aggregate` k-anonymity + differential-privacy hybrid), `ops` (`introspect()` dashboard), `outbound-webhooks` (`live.webhooks.outbound` sign / retry / dead-letter / replay), and `phases` (attach lifecycle + `ctx.batch` atomicity across an await boundary). The game demos keep their simulation in pure `.shared.js` modules shared verbatim by server and client. Two supporting API routes: `api/demos/webhook-sink` (HMAC-verified receipt sink) and `api/demos/set-tenant` (session tenant switcher). Homepage tiles carry a per-demo `since` badge; demos with persistent user content (`offline`, `tenants`, `flags`, `outbound-webhooks`, `phases`) register with the purge cron.

- **0.6 platform wiring: coordinators, admin plane, tenancy, protocol version.** `src/lib/server/redis.js` now constructs the full 0.6 coordinator set (CRDT cluster, smooth cluster, topic broadcast, alarm store, dead-letter store, retry budget, webhook breaker) inside `activateRedisInfrastructure()`, exposed via `redisCoordinators()` and torn down on shutdown. `src/hooks.ws.js` uses `realtime({ tenant, admin, protocolVersion })` as a config-only seam (the hand-rolled init/cron hooks stay authoritative) and exports `admin`, so the adapter mounts the fail-closed `/__realtime/*` plane (introspect, DLQ inspect + replay, lifeline metrics; bearer `ADMIN_TOKEN`, unset = deny all). Identity sessions gain an optional `tenant` field (`acme` / `globex`). `src/lib/protocol-version.js` pairs `realtime({ protocolVersion })` with the client's `configure({ protocolVersion })`; a tab whose baked bundle is older than the server gets a sticky `outdated` health state and the layout's reload banner. `svelte.config.js` sets `healthCheckPath: false` - the 0.6 adapter default `/healthz` would shadow the app's dependency-aware route - and pins the readiness probe at `/readyz`.

- **Versioned database migrations replace `schema.sql` and runtime DDL.** Ordered, checksummed SQL files under `migrations/` are applied by `scripts/migrate.mjs` (`npm run migrate`) under a Postgres advisory lock, recorded in a `schema_migration` table, and re-verified by checksum on every run. A `migrate` compose service runs them pre-traffic (the `app` service waits on `service_completed_successfully`), and `deploy.sh` applies them before starting replicas. Runtime request/worker startup performs no DDL anymore: the `ALTER TABLE` bootstrap in `hooks.server.js` is gone, and startup only ensures well-known application data exists.

- **Readiness endpoints.** `GET /healthz` returns structured per-dependency readiness (`postgres` including applied-migrations check, `redis`, with bounded probe budgets via `READINESS_TIMEOUT_MS`) as 200/503 JSON; a per-container Unix-socket probe (`$lib/server/local-health` + `scripts/container-healthcheck.mjs`) backs the Docker `HEALTHCHECK` without traversing the public listener. `deploy.sh` and the new `scripts/deployment-smoke.mjs` gate rollouts on it.

- **Redis failure-domain isolation.** New `$lib/server/redis-breakers` supplies separate circuit breakers for the realtime infrastructure and the identity-session store, so session-store failures cannot open the realtime breaker (and vice versa); session reads/writes are bounded by `REDIS_SESSION_TIMEOUT_MS`. `$lib/server/redis-options` bounds command retries, initial-connect attempts, and reconnect backoff so no Redis call can hang a request indefinitely. `$lib/server/redis-command-safety` observes every command promise so extension-owned fire-and-forget commands (timers, reconnect paths) cannot terminate the worker as unhandled rejections.

- **Note-move buffering extracted to `$lib/server/note-buffer`.** The per-note write-behind cache from the boards module now lives in its own unit-tested module with generation-tracked merges: a buffered position always survives a concurrent DB read, a failed flush leaves the entry dirty for retry, and a move that races a flush keeps the newer position. During a Postgres outage, moves on a warm note keep publishing and the last position flushes durably once Postgres returns (covered by the new `e2e/resilience.spec.js`).

- **CI and a unit-test tier.** GitHub Actions workflow runs `npm ci`, `npm audit --audit-level=high`, and `npm test` (unit tests + the safe e2e tier) on Node 22.19. New `tests/unit/` suite covers the advisory lock, note buffer, breakers, Redis options and command safety, e2e target validation, and field validators. Local runners: `npm run test:unit`, tiered e2e via `scripts/run-local-e2e.mjs` (`safe` / `main` / `isolated` / `cluster` / `resilience` / `stress` / `destroyer` / `diagnostics` / `complete`), and `npm run check` (svelte-check + syntax sweep of every shipped .js/.mjs).

- **Deployment pipeline hardening in `deploy.sh`.** Images are tagged with the exact git revision (rollback never relies on a mutable `latest`), the Linux entrypoint is byte-smoke-tested before rollout, migrations run pre-traffic, and a failed rollout automatically rolls replicas back to the previous image (`docker-compose.rollback.yml` disables the image-local healthcheck so older images can restart) and re-verifies the site with an external smoke check (readiness + page + WebSocket upgrade). The certbot service now also verifies the served certificate after each renewal (`scripts/verify-served-cert.sh`); transient renew/verify failures log and retry at the next 12h interval.

- **E2E target safety.** `scripts/test-target.mjs` rejects non-loopback E2E targets unless `ALLOW_REMOTE_E2E=1` is set explicitly, so a stray `BASE_URL` can no longer point the destroyer or stress suites at production by accident. Shared WS RPC helpers moved to `e2e/ws-rpc.js`.

- **Operational env knobs (all optional).** `DATABASE_POOL_MAX` (default 10), `DATABASE_CONNECT_TIMEOUT_MS` (2000), `REDIS_SESSION_TIMEOUT_MS` (1000), `READINESS_TIMEOUT_MS` (2500), documented in `.env.example`. `.nvmrc` and an `engines` floor pin Node >= 22.19.0; `.gitattributes` normalizes line endings.

- **SIGUSR2 heap-snapshot trigger in `src/hooks.ws.js`.** `kill -SIGUSR2 <node-pid>` on the host writes a `heap-<timestamp>-<pid>.heapsnapshot` file into `HEAP_SNAPSHOT_DIR`, which defaults to the OS temp directory and is settable so a container whose working directory is owned by root can point the snapshot somewhere writable. Loadable in Chrome DevTools (Memory tab -> Load profile). Synchronous stop-the-world pause for the snapshot (~50-500ms depending on heap size) and the signal isn't reachable from outside the host. Useful for heap-retention diagnostics on a live worker.

### Changed

- **BREAKING (local scripts): lean-root restructure.** The eight root shell scripts moved to `scripts/` (`deploy.sh`, `entrypoint.sh`, `init-app-role.sh`, `init-certs.sh`, `renew-certs.sh`, `reset-all.sh`, `reset-db.sh`, `reset-redis.sh`; each now `cd`s to the repo root itself), and the test trees moved to `test/e2e` (was `e2e/`) and `test/unit` (was `tests/unit`). Anything invoking the old paths - shell history, local aliases, external runbooks - needs the new prefix. Playwright config, unit runner, `jsconfig.check.json`, `.dockerignore`, the Dockerfiles, and the README all reference the new layout.

- **The demo gallery chrome learned the new demos.** The homepage catalog and the `/demos` sidebar register all 34 demos; tiles show a per-demo `since` version badge. `/demos/pressure` renders the 0.6 pressure payload (PSI `cpuSome10`, cgroup `throttledRatio`, `maxBufferedBytes`, `backpressuredConnections`) alongside the scalar. The topic registry (`src/lib/server/topics.js`) covers every new demo topic and the new modules reference it, keeping it the single source of truth for the wire namespace.

- **Bumped the realtime stack to the 0.6.0-next lines: `svelte-realtime` `^0.6.0-next.85`, `svelte-adapter-uws` `^0.6.0-next.75`, `svelte-adapter-uws-extensions` `^0.6.0-next.52`.** The adapter CRDT client codec no longer includes server `node:` builtins in the browser bundle, realtime's SSR stubs provide the `live.flag` set-merge readable and multiplayer `room().bindDoc` method, and extensions' `presence.purgeUser` handles topic-level observer refcounts for `live.forget`. The adapter reacts to browser `online`/`offline` events so the offline queue arms without waiting for a ping timeout; `live.smooth({ onTick })` arms its tick on a bare subscribe so server-driven entities animate for a watching-but-idle client (`arena` / `shooter`); and a `live.room({ owner: true })` first joiner receives the ownership its own join claimed (`lobbies`). The 0.6 extensions stamp `user_id` (and `tenant_id` on idempotency rows) into the durable jobs stores so a user's rows can be purged; the demo's `demos_jobs_*` tables run `autoMigrate:false`, so migration `003_demo_jobs_erasure_columns.sql` carries the same forward-only ALTERs.

- **`editNote` accepts only `content` and `color`; position fields moved exclusively to `moveNote` / `focusNote`.** The note buffer owns x/y during a drag (a buffered position always wins over a DB read), so an `editNote` position write would be published and then reverted by the next flush. `validateNoteFields` drops `x` / `y` / `z_index` from the edit allowlist; a position-only `editNote` payload now returns a VALIDATION error. All in-repo callers already used `moveNote` / `focusNote`.

- **`npm run build` wraps vite via `scripts/build.mjs`.** SvelteKit's post-build analysis imports server chunks under `NODE_ENV=production`, which would trip the fail-closed webhook-secret check on machines without the real secret; the wrapper supplies an analysis-only placeholder while production startup still reads its own environment. `svelte-check` runs against a dedicated `jsconfig.check.json`.

- **`/demos/pressure` labels its publish-rate source.** Production reads the adapter's pressure snapshot as before; `vite dev` (where the dev platform reports a zero snapshot) falls back to a demo-side generated-load counter and the payload says which source produced the number, so the readout is never silently wrong in dev.

- **Removed `websocket.compression` from `svelte.config.js` (was `1` = SHARED_COMPRESSOR; now omitted, reverts to uWS default `0` = DISABLED).** Empirical: enabling permessage-deflate at 1000-cursor stress on Hetzner CCX13 saturated both modes -- SHARED_COMPRESSOR=1 because all 1000 subscribers serialized through one deflate context, and DEDICATED_COMPRESSOR_3KB=9 because per-connection contexts at scale fan-out to ~1000 simultaneous compress operations per cycle. In both cases, TLS handshake latency climbed from ~100ms to 8+ seconds during sustained load, and the e2e harness declared the demo unresponsive across 7 of 8 shards. The bandwidth win compression promises is not worth the CPU cost on a 2-vCPU box at this connection count. Wire-byte reduction at this scale belongs at the wire-format layer, not in deflate.

- **Bumped `svelte-adapter-uws` from `^0.5.6` to `^0.5.8` and `svelte-adapter-uws-extensions` from `^0.5.7` to `^0.5.9`.** Two coordinated upstream changes consumed in this bump. **(1) Presence diff + relay batching via `setTimeout(0)` (adapter 0.5.8, extensions 0.5.9).** Same bug class the 0.5.6 cursor always-tick rewrite fixed -- `bufferDiff` in `redis/presence.js` and the cross-worker relay scheduler in `redis/pubsub.js` / `redis/sharded-pubsub.js` previously deferred their batched flush via `queueMicrotask`, which drains between WS dispatches in uWS's per-socket task model. Mass-join into a populated presence topic produced O(N) one-entry diffs instead of one batched per topic; the demo's cap probe at 8000 ws measured ~800 KB/conn outbound buffer accumulation vs the steady-state ~40 KB/conn linear curve. `setTimeout(0)` lands in libuv's timers phase after the poll phase has dispatched every ready socket message, so all co-arriving joins coalesce into one diff per topic. **(2) BREAKING: presence wire event names renamed `presence_state` -> `state`, `presence_diff` -> `diff` (adapter 0.5.7, extensions 0.5.8).** The `__presence:` topic prefix already namespaces the channel, so the redundant `presence_` event-name prefix was dropped to match the wire shape of cursor (bare `catalog`/`update`/`bulk`/...), groups, and replay. **Breaking only for hand-rolled wire decoders;** the bundled `presence()` Svelte store (which the demo uses for both `presence('global')` and `presence('board:UUID')`) updates in lockstep, so the demo's callers are unaffected. Prometheus metric names (`presence_diff_frames_total`, `presence_diff_coalesced_total`) are unchanged -- they are Prometheus-side identifiers, not wire events. See respective package CHANGELOGs for full mechanics.

- **Bumped `svelte-adapter-uws` from `^0.5.5` to `^0.5.6` and `svelte-adapter-uws-extensions` from `^0.5.6` to `^0.5.7`.** Supersedes the 0.5.5 / 0.5.6 `queueMicrotask` defer for cursor leading-edge fragmentation. The microtask defer assumed co-arriving broadcasts share a JS task -- they don't: uWS dispatches each WS message as its own task and microtasks drain between dispatches, so the deferred flush fired BEFORE the next socket's handler ran. Demo verification at 1000-mover load on Hetzner CCX13 measured ~99% UPDATE / ~1% BULK under 0.5.5+0.5.6, essentially identical to the pre-fix shape -- per-cursor effective rate still ~0.14 Hz against the 125 Hz target. The always-tick rewrite drops the leading-edge sync fire AND the microtask defer; every `broadcast()` (and `enqueueInbound()` in the cluster path) queues into `dirtyTopics` and arms the tracker-wide `tickTimer`. The `setTimeout(0)` arm fires after libuv's poll phase processes every ready message on every socket, so flushBoth sees the fully-accumulated dirty map from all source sockets in the same event-loop iteration. Cost: up to `topicThrottleMs` of latency for the first message on an idle topic (acceptable at 8-16 ms cursor cadence); benefit: structurally correct independent of dispatch model. Both fixes ship together because extensions 0.5.7 requires adapter `^0.5.6`. See respective package CHANGELOGs for full mechanics.

- **Bumped `svelte-adapter-uws` from `^0.5.4` to `^0.5.5`.** Two production-stress fixes filed against the demo during the 1000-cursor smoothness investigation. (1) **`platform.*` closed-WS race.** `platform.subscribe`, `unsubscribe`, `send`, `sendCoalesced`, `sendTo`, and `request` previously threw uWS's `"Invalid access of closed uWS.WebSocket"` when the underlying socket closed during an awaited gate (e.g. the user-subscribe hook chain). Uncaught -> worker exit -> Docker restart -> hundreds of subscribers dropped per cascade. Adapter now swallows the throw, returns a success-shaped no-op sentinel, and bumps a new `platform.closedWsAborts` counter so operators can detect drop frequency. The demo's stress run was crashing `app-3` deterministically under mass-connect on the 2-replica deploy; this fix eliminates the cascade. (2) **Cursor `topicThrottle` leading-edge fragmentation.** `broadcast()` in `plugins/cursor/server.js` now defers the leading-edge flush by `queueMicrotask`, so cursors co-arriving in the same JS pass batch into one bulk frame instead of fragmenting into one single-cursor UPDATE + N-1 trailing entries. The demo's smoothness probe pre-fix measured 1794 UPDATE / 38 BULK (86% fragmentation) over 30s at 1000-mover load; per-cursor effective rate collapsed to 0.14 Hz against a 125 Hz target. Adapter microbench (100 bursts x 250 cursors) post-fix: 0 UPDATEs / 100 BULKs of exactly 250 entries each. See `svelte-adapter-uws` CHANGELOG for full mechanics.

- **Bumped `svelte-adapter-uws-extensions` from `^0.5.4` to `^0.5.6`.** Two coordinated fixes mirroring the adapter 0.5.5 work. (1) **`presence.join` + `cursor.attach` throw `WsClosedError` instead of silently undoing.** Pre-fix, both functions detected a closed WS after `await subscribeToTopic` (via the `getBufferedAmount` probe) and returned silently after state rollback; the calling `live()` wrapper saw no error and reported the RPC as `status="ok"`. Under mass-connect, 10-15% of `boards/cursors/joinBoard` RPCs were silently dropped this way -- the metric lied. Now throws `WsClosedError` (stable code `'WS_CLOSED'`, re-exported from both modules) so the RPC metric labels these as errors and callers (including `PresenceBar.svelte`'s retry path) can branch on the cause. Adds `presence_joins_aborted_total{topic,reason}` and `cursor_attaches_aborted_total{topic,reason}` for fleet visibility. (2) **`redis/cursor.js` mirrors the adapter's microtask-deferred leading-edge** for the cluster path, including `enqueueInbound()` for peer-relayed cursors. `cursor.attach` switches to raw `ws.subscribe` so the WsClosedError throw contract survives adapter 0.5.5 swallowing uWS throws at the platform layer (without this switch, both branches return null and the caller can't distinguish closed-WS from success). Peer dep floor bumped to `svelte-adapter-uws ^0.5.5`. See `svelte-adapter-uws-extensions` CHANGELOG for full mechanics.

- **Bumped `svelte-adapter-uws` from `^0.5.3` to `^0.5.4`.** Cursor flush scheduler rebuilt: per-topic `setTimeout` (which compounded drift under load because `lastFlush` was anchored on actual fire time, pushing every subsequent cycle's deadline) replaced with one tracker-wide `tickTimer` aimed at the next earliest topic deadline; `lastFlush` now advances by `topicThrottleMs` (target-anchored), so a late fire affects exactly one cycle and a multi-cycle backlog under saturation collapses to `now` instead of producing phantom catch-up fires. The demo's smoothness probe measured per-worker fan-out at ~50Hz against a `topicThrottle: 8` (125Hz) target on the CPX22 deploy pre-fix; the target-anchored scheduler restores intended cadence under saturating incoming RPC load. Adds a `stats()` accessor on the cursor tracker returning `{flushes, driftMeanMs, driftMaxMs, dirtyTopicsCurrent, activeTopicsTotal}` -- always-on, near-zero cost -- so operators can detect sustained event-loop saturation (`driftMeanMs > topicThrottle`) or GC pauses (`driftMaxMs` spikes vs. mean) from a single call. Also soft-flips the presence server `heartbeat` default from `0` (disabled) to `30000` (30s) and the client `maxAge` default to `90000` (3x safety); this demo already sets both explicitly (`src/lib/server/redis.js` and the presence-store callers), so no behavior change here. See `svelte-adapter-uws` CHANGELOG for full mechanics.

- **Bumped `svelte-adapter-uws-extensions` from `^0.5.3` to `^0.5.4`.** Cluster cursor smoothness fix. Pre-fix, each uWS worker emitted both its own local cursor flush AND immediately republished peer-relayed cursors (received via the Redis pub/sub channel) as a separate frame, so any single subscriber saw tight doublets per cycle. The demo's smoothness probe at `e2e/_smoothness-probe.spec.js` measured `p50 = 0ms` inter-frame intervals with 38% of those tight (<3ms) pairs carrying keys from a different worker's `instanceId` than the previous frame -- the cross-replica double-emit pattern, observable as jitter on 120Hz displays and doubling outbound bytes per subscriber. Post-fix, the Redis subscriber handler in `redis/cursor.js` routes inbound `update` / `bulk` frames into a per-topic `inboundDirty` map; the next local flush emits one combined frame covering local + peer cursors. The relay payload remains the local-origin slice only -- re-relaying received cursors would loop (filtered at receiver, but wastes pub/sub bandwidth `O(worker_count)`) and would double the `queueSnapshot` HSET storm (origin owns the HSET). `catalog` / `join` / `remove` bypass aggregation: low-frequency roster events where latency matters more than smoothness. Mirrors the matching scheduler rebuild + `stats()` accessor from the adapter (above). Rolling-deploy safe: old worker still emits the legacy doublet pattern for subscribers on new workers; full benefit when every worker is on `^0.5.4`. See `svelte-adapter-uws-extensions` CHANGELOG for full mechanics.

- **Bumped `svelte-realtime` from `^0.5.3` to `^0.5.4`.** 0.5.4 closes the dev-mode publish-rate-sampler retention leak via WeakRef + per-process epoch; sampler self-clears when its captured platform is GC'd or when reset / disable bumps the epoch. The demo's `docker-compose.yml` already sets `NODE_ENV=production` so the dev path is dead in this deployment regardless, but the framework fix means a future deploy with a missing `NODE_ENV` (or anyone running locally in dev) no longer leaks. See the framework CHANGELOG for full mechanics.

- **Identity cookie now has explicit `secure: !dev` and `sameSite: 'lax'`.** Previously the `cookies.set('identity', ...)` calls in `+layout.server.js` and `api/demos/set-org/+server.js` set `path` / `maxAge` / `httpOnly` but relied on SvelteKit defaults for `secure` and `sameSite`. SvelteKit's defaults are reasonable but explicit beats implicit; this future-proofs against a SvelteKit default-flip and makes the intent visible at the call site. `secure: !dev` means cookies require HTTPS in production but are allowed over HTTP in dev mode where the dev server runs at localhost.

- **`build.sourcemap: false` set explicitly in `vite.config.js`.** Vite's default depends on env/mode and could swap to `true` under a debug build path. Pinning to `false` prevents a future config drift from leaking server-source maps into the production bundle.

- **Docker base images pinned by digest.** `node:22-trixie-slim`, `postgres:17-alpine`, and `redis:7-alpine` in `Dockerfile`, `Dockerfile.postgres`, and `docker-compose.yml` are now suffixed with `@sha256:<digest>` so reproducible rebuilds cannot accidentally pull in a re-tagged base image. Bump the digests manually when the operator decides to pull in upstream security fixes; the existing `docker compose build` does not auto-resolve to newer image versions once pinned.

- **Production image installs only runtime dependencies.** Pre-fix, the production stage copied `node_modules` from the build stage, carrying every devDep (vite, svelte-check, playwright, etc.) into the runtime image. Fix: the production stage now runs `npm ci --omit=dev` directly against the same `package-lock.json`, then copies only the build artifacts (`/app/build`). Net result: a smaller image, zero devDeps shipped, and no chance of a future test/build tool getting executed at runtime. The build stage still installs full deps (it needs vite to build).

- **Redis bound to `127.0.0.1` and supports optional `REDIS_PASSWORD` AUTH.** Pre-fix, `docker-compose.yml` ran redis with `--protected-mode no` AND port mapping `6379:6379` (= `0.0.0.0:6379` on the host), making the cache directly reachable from any peer with network access to the host. This was a real exposure for deployments where the host firewall doesn't block 6379. Fix: (a) port mapping changed to `127.0.0.1:6379:6379` so only the host can reach redis, (b) `--protected-mode no` dropped (no longer needed, and keeping the default fail-closed posture is a defense layer for future misconfigurations), (c) the redis service's `command` now branches on `REDIS_PASSWORD`: when set, starts with `--requirepass`; when unset, starts unauthenticated (preserves existing-deployment behavior - no operator action required at upgrade time). The app's `REDIS_URL` mirrors with `redis://:${REDIS_PASSWORD:-}@127.0.0.1:6379`. Healthcheck also adapts. `.env.example` documents the option. Operators wanting AUTH set `REDIS_PASSWORD` in `.env` and recompose. Existing deployments without the variable keep working unchanged but now without the public 6379 surface.

- **`POST /api/demos/set-org` rejects cross-origin requests at the application layer.** SvelteKit's built-in CSRF check (in 2.59.x and earlier) fires only on form-content-types: `application/x-www-form-urlencoded`, `multipart/form-data`, `text/plain`, and SvelteKit's binary-form type. JSON POSTs are skipped by intent - the framework relies on browser CORS preflight + the `sameSite: lax` cookie attribute to defend cross-site CSRF for JSON. Both layers already protect this endpoint in practice (the identity cookie is sameSite: lax; no permissive CORS headers are set), but a future cookie-attr regression (sameSite: none) or a non-browser client bypassing CORS would reopen the gap. Defense-in-depth: the handler now reads `request.headers.get('origin')` and errors 403 if non-null and non-matching `url.origin`. Same-origin requests (the only legitimate use of this endpoint - the `/demos/denials` org-picker) continue to work unchanged.

- **`.gitignore` now excludes `*.pem`, `*.key`, `*.crt`, `*.pfx`, `*.p12`.** Pre-fix, only `.env*` was ignored - so Let's Encrypt artifacts (`fullchain.pem`, `privkey.pem`, `cert.pem`), self-signed dev certs from `init-certs.sh`, and Windows certificate bundles (`.pfx`, `.p12`) would slip into a commit on `git add .` from the wrong terminal. None are currently tracked (verified via `git ls-files | grep -iE '\.(pem|key|crt|pfx|p12)$'`), so the change is preventative rather than remediating - no historical commits need scrubbing. The same patterns landed in the docs repo's `.gitignore` under the same date.

- **`e2e/destroyer-standalone.js` no longer disables TLS verification process-wide.** Pre-fix, the script set `process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'` at module load, which disables certificate verification for EVERY subsequent TLS handshake in the process - not just the destroyer's own fetch calls. The WebSocket open at line ~50 already used a scoped `rejectUnauthorized: false` per connection; the global mutation was the remaining bypass. A future maintainer adding a fetch to a third-party endpoint (a metrics push, a webhook callback, anything) would unknowingly skip cert verification on that endpoint because the global toggle was still set. Fix: import `Agent` from `undici` (Node's bundled HTTP client; added as devDependency so the Agent class is reachable via public ESM import), construct a single `insecureDispatcher = new Agent({ connect: { rejectUnauthorized: false } })` for this script's two `fetch` calls (`getBoardId` and `checkServer`), and remove the global env mutation. Each fetch now passes `{ dispatcher: insecureDispatcher }`. The destroyer's behavior against self-signed certs is unchanged; what changed is that the bypass is now bounded to the two endpoints the destroyer actually hits.

- **All six top-level shell scripts (`deploy.sh`, `init-certs.sh`, `renew-certs.sh`, `reset-all.sh`, `reset-db.sh`, `reset-redis.sh`) switched from `set -e` to `set -euo pipefail`.** Plain `set -e` catches only direct command failures in straight-line code; it misses (a) failures in the left side of a pipeline (the `false | tee` shape - the script proceeds even though the upstream errored) and (b) unset-variable references (a typo like `$DOAMIN` silently expands to empty string and feeds the empty string into `docker compose exec`). `set -u` (nounset) makes the typo error out; `pipefail` propagates pipeline failures. Audited each script for compatibility before flipping: the only scripts that read environment vars are the reset trio (`${CONFIRM:-}` is `set -u`-safe) and `init-certs.sh` (`${1:?...}` / `${2:?...}` are also `set -u`-safe by design). Pure `docker compose` driver scripts with no variable reads inherit the safer semantics for free.

### Fixed

- **`/demos/multiplayer` headline now commits the typed value.** Clicking the Set-headline button blurred the input, which flipped `editing` false and let the "mirror the live headline into the draft" effect overwrite the just-typed text with the current (default) headline before the submit handler read it - so the RPC published the default. The submit button now suppresses the focus steal (`onmousedown` preventDefault), so the input keeps focus through the submit and the draft survives.

- **`/demos/kanban` board survives a reload.** The document declared no `persist` hooks on the assumption that the in-memory server replica lives for the process lifetime; in fact the framework releases a document's replica once its last subscriber disconnects, so a lone visitor's reload reset the whole board. Added a Redis snapshot `persist` (24h TTL, same shape as `/demos/collab-editor`), which also bounds the previously-unbounded public board.

- **`/demos/flags` reads the flag stores directly again.** With the realtime SSR flag stub now published, the page dropped its `onMount` + manual-subscribe workaround and reads `$banner` / `$darkLaunch` straight off the stores.

- **Page-local `configure()` calls no longer drop the app-wide client options.** `configure()` replaces the realtime client config wholesale, so the upload page's `configure({ upload: { frameSize } })` silently un-set the resume-grace window and the protocol version the root layout had established (the offline page worked around it by re-asserting both inline). New `$lib/configure-app.js` exports `configureApp(options)`, which merges the app defaults under the page's options; the layout, the upload page, and the offline page all go through it now.

- **`docker-compose.yml` sets `NODE_ENV=production` for the `app` service.** Pre-fix, the container had `NODE_ENV` unset; Node read it as `undefined`. svelte-realtime gates its dev-only publish-rate-warning sampler on `process.env.NODE_ENV !== 'production'` (treats anything other than `'production'` as dev). With the gate open, every call to `_getCtxHelpers(platform)` armed a `setInterval` for that platform and registered the platform in a strong-reference `Set` (`_publishRateActivePlatforms`). Combined with the cron tick's per-fire `bus.wrap(_cronPlatform)` minting a fresh wrapped platform every second on the leader, the Set accumulated one entry per fire at ~7 Hz across the news / topk / cluster-cron / notifications / pressure crons. Each retained entry kept the wrapped platform's full helpers + getters + an active timer alive. Heap grew by ~100 MB/hour on the leader worker until OOM. Setting `NODE_ENV=production` constant-folds the dev branch dead and the leak path stops at boot. Existing `bus.wrap`, `_getCtxHelpers`, and `_publishRateActivePlatforms` shapes upstream are unchanged; this fix is purely an environment correction. (Defense-in-depth follow-up belongs upstream in svelte-realtime: `_publishRateActivePlatforms` should be a `WeakSet`, not a `Set`, so a forgotten `NODE_ENV` cannot leak in dev either.)

- **`src/lib/server/upload.js` chunks Map switched to a Set of hashes only; bytes are no longer retained.** Pre-fix, every uploaded chunk's raw `Uint8Array` (up to 1 MB) stayed in a module-level `Map<hash, Uint8Array>` until `purgeMemory()` cleared it. Purge runs on a leader-gated cron, so non-leader workers in a clustered deploy never cleared their local Map and the Map grew without bound at upload rate. Bytes were also never read back (the demo's wire surface returns dedup metadata only; `getChunk` was exported but had no callers). The new shape keeps only the hash strings (Set membership for dedup checks), which is bounded at `MAX_FILES * avg-chunks-per-file` entries (~KB total). Removed the unused `getChunk` export; `storeChunk(hash)` no longer accepts the bytes argument.

- **`/demos/chaos` `states` Map now cleared on WS close.** Pre-fix, the demo's per-user state Map (`states: Map<userId, ...>`) was documented as "demo accepts the leak": every user who ran `startChaos` and disconnected without clicking Stop left an orphan entry that the 100ms ticker iterated forever, publishing into a topic with no subscribers. Anonymous demo users get a fresh `ctx.user.id` per session, so orphans accumulated one per session. Added an `onClose(ws)` export wired from `src/hooks.ws.js` close handler that calls `states.delete(ws.getUserData().id)`. Same fix shape that other in-process demo state should use; chaos was the only such demo.

- **`docker-compose.yml` now plumbs the 0.6 env vars into the `app` container.** The compose `environment:` block never forwarded `ADMIN_TOKEN`, `DEMO_OUTBOUND_WEBHOOK_SECRET`, `ROOMS_CODE_SECRET`, or `SSL_WATCH`, so values set in the operator's `.env` never reached the app process (Compose only forwards keys it interpolates). The most visible effect: the fail-closed `/__realtime/*` admin plane read `env.ADMIN_TOKEN` as unset and denied every request, including a correct bearer. All four are now forwarded as `${VAR:-}`, so `.env` values flow through and unset stays a safe default (admin plane fail-closed, optional secrets on their dev fallbacks).

- **TLS hot-reload (`SSL_WATCH`) defaults off for the host-networking deployment.** `svelte-adapter-uws` next.75 defaults `SSL_WATCH=1` - a restartless in-process cert reload that swaps the served cert as a uWS SNI server name. Under this stack's `network_mode: host` + SO_REUSEPORT layout that swap leaves the listener refusing external TLS handshakes (clients see the connection closed mid-handshake), even though the process logs a successful `:443` bind. Renewal here is already restart-based (certbot + `entrypoint.sh` graceful-restart on a fingerprint change), so the adapter watcher is redundant; `docker-compose.yml` and `.env.example` default `SSL_WATCH=0`. (Upstream follow-up: the adapter's SNI-swap reload should coexist with host-networking clustering so `SSL_WATCH=1` is safe there.)

### Security

- **App connects to Postgres as the non-superuser `stickynotes_app` role.** Pre-fix, the demo's `DATABASE_URL` connected as `postgres` - the superuser bootstrap role created by the official postgres image. An RCE landing inside the node container had full DDL / role-management / cross-database access from the connection it already held. Fix: a new `init-app-role.sh` runs once on first postgres init (via `/docker-entrypoint-initdb.d/00-init-app-role.sh`) and creates the `stickynotes_app` role with the password from `STICKYNOTES_APP_PASSWORD`. `schema.sql` runs a `SET ROLE stickynotes_app` block so the `board` / `note` tables, the `note_board_id_idx` index, and the `archive_old_notes()` function are all owned by `stickynotes_app`. Owner privilege lets the runtime `ALTER TABLE` in `hooks.server.js` continue to work without granting the app role broader rights. The role is NOT a superuser (`rolsuper=f`), cannot create other roles (`rolcreaterole=f`), cannot create databases (`rolcreatedb=f`), and has no privilege on databases other than `stickynotes`. The `postgres` superuser password (`POSTGRES_PASSWORD`) is still required for the image's first-init bootstrap and for operator ad-hoc maintenance (`docker exec -it <container> psql -U postgres`), just not for the app's runtime connection.

  **Operator action required (existing deployments).** docker-entrypoint-initdb.d only runs on fresh volume init, so existing deployments must create the role manually and transfer table ownership ONCE before redeploying:

  ```bash
  # 1. Set STICKYNOTES_APP_PASSWORD in .env (a fresh 32-char random string is fine).
  # 2. Run this from the existing deployment host:
  docker compose exec postgres psql -U postgres -d stickynotes <<'SQL'
    CREATE ROLE stickynotes_app WITH LOGIN PASSWORD 'paste-STICKYNOTES_APP_PASSWORD-here';
    GRANT USAGE, CREATE ON SCHEMA public TO stickynotes_app;
    ALTER TABLE board OWNER TO stickynotes_app;
    ALTER TABLE note OWNER TO stickynotes_app;
    ALTER FUNCTION archive_old_notes() OWNER TO stickynotes_app;
  SQL
  # 3. docker compose up -d (recreates the app container with the new DATABASE_URL).
  ```

  Fresh deployments (operators wiping the data volume or starting from scratch) get the role created automatically by the init script - no manual step needed.

- **Identity moved from a JSON cookie to a server-side session keyed by an opaque cookie-id.** Pre-fix, the identity cookie was plain JSON; the `/demos/denials` org ACL is keyed off `userData.org` which derives from this cookie, so any browser-side attacker who controls their own cookie can switch orgs at will. Considered HMAC-signing the payload (and shipped a prototype), then refactored to the canonical session-store pattern: the cookie is now a 128-bit opaque base64url session-id (~22 chars), and the actual identity (`id`, `name`, `color`, `org`) lives in Redis under `identity-session:<id>` as a hash with a 30-day sliding TTL. Forgery requires guessing a 128-bit random id (computationally infeasible). Compared to HMAC, this pattern gains: trivial per-user revocation (`DEL identity-session:<id>`), trivial field mutation (`HSET identity-session:<id> org globex` for the org-switch endpoint), and no long-lived shared secret to rotate or distribute across replicas. New module `$lib/server/identity-session` exports `lookupSession`, `createSession`, `updateSessionField`, plus `tryParseLegacyJsonCookie` for one-shot migration of pre-this-change visitors (their displayed name carries over). Wired through `+layout.server.js`, `hooks.ws.js`, `api/demos/set-org/+server.js`. The `COOKIE_SECRET` env var added in the earlier iteration is removed - the new pattern needs no secret. svelte-check passes with zero errors.

- **`/metrics` endpoint gated by `METRICS_SCRAPE_TOKEN` when set.** Pre-fix, the metrics endpoint was always reachable. Fix: when the env var is set, the handler requires a matching `X-Scrape-Token` header and 401s otherwise. When unset (default), the endpoint stays open - no behavior change for existing deployments. The endpoint's own comment already recommended gating; this implements it. `.env.example` documents the option.

- **Webhook secret fails closed in production.** `src/live/demos/news.js` previously fell back to a hardcoded `'demo-news-secret'` string when `DEMO_NEWS_WEBHOOK_SECRET` was unset, including in production - so the secret used to verify HMAC-signed webhook events was a value checked into the repo. Fix: the fallback now throws at module load when `NODE_ENV === 'production'`. Dev keeps the same fallback so a fresh checkout works without env setup.

- **Postgres bound to `127.0.0.1`.** Pre-fix, `docker-compose.yml` exposed Postgres on `5432:5432` (= `0.0.0.0:5432` on the host); operators with permissive host firewalls had a direct DB connection surface from any peer. Fix: port mapping changed to `127.0.0.1:5432:5432`. The app continues to reach Postgres via the docker bridge network (DNS name `postgres:5432`, see the network refactor below). External `psql -h <host>` from another machine is now blocked; operators run `docker compose exec postgres psql ...` or open a sidecar tunnel when DB access from the host machine is needed. Mirrors the docs repo's pre-existing 127.0.0.1 bind.

- **App container no longer uses `network_mode: host`.** Pre-fix, the app shared the host's network namespace and connected to redis/postgres at `127.0.0.1:6379` / `:5432` (the host's loopback). This works but couples the app to the host's network stack and conflicts with the localhost-bind changes (the loopback `127.0.0.1:6379` mapping on the redis service was bypassed by host networking - the app was hitting redis via the host's docker-proxy port mapping anyway). Fix: drop `network_mode: host`, publish port 443 explicitly via `"443:3443"` (container listens on 3443 as the non-root `node` user; docker-proxy handles the host-side 443 binding), and resolve redis/postgres via the docker bridge network's embedded DNS (`redis:6379`, `postgres:5432`). **Operator action required**: this is a coordinated networking change. Verify in staging that TLS handshake completes on https://your-domain before deploying to production. Cert volume mount (read-only at `/etc/letsencrypt`) is unchanged. Performance: one extra docker-proxy hop on inbound TLS, negligible for WebSocket/SSE-shaped workloads.

- **App container runs as the unprivileged `node` user.** Pre-fix, the demo's Dockerfile had no `USER` directive, so the app ran as root inside the container - giving any RCE inside node access to the full container's filesystem and capabilities. Fix: install `gosu`, copy a new `entrypoint.sh` that (a) copies the Let's Encrypt privkey (mode 0600 root) into a node-readable location and rewrites the SSL_CERT/SSL_KEY env vars to point at the copy, (b) execs `gosu node node build` to drop privileges before the app starts. Mirrors the docs repo's pattern. The image's port stays at 3443 (non-privileged) so no `cap_net_bind_service` is needed; docker-proxy handles the host:443 binding. **Operator action**: ensure your deployment workflow runs `docker compose build` to rebuild the image with the new entrypoint; the running container needs replacement.

- **`reset-all.sh`, `reset-db.sh`, `reset-redis.sh` now require `CONFIRM=yes` to run.** Pre-fix, anyone with `docker exec` access (or shell access to the operator's checkout) was one `./reset-all.sh` away from `TRUNCATE note, board CASCADE` plus `redis-cli FLUSHALL` against the running demo. A muscle-memory `./reset-` followed by a tab-complete in the wrong terminal pane would wipe production demo state with no second prompt. The scripts now check `[ "${CONFIRM:-}" != "yes" ]` before any destructive command and exit 1 with a usage hint; the new invocation is `CONFIRM=yes ./reset-all.sh` (or `./reset-db.sh`, `./reset-redis.sh`). The guard fires before `cd "$(dirname "$0")"` so even a script invoked from the wrong directory cannot proceed accidentally.

- **`reset-*.sh` excluded from the prod Docker image via `.dockerignore`.** Pre-fix, the scripts shipped inside the container at the workdir root (no `.dockerignore` rule excluded them) and were reachable via `docker exec demo-app bash /app/reset-all.sh`. Even with the new `CONFIRM=yes` guard at the script level, the principle is that operator tooling for tearing down dev data has no business being inside a production image - so the scripts are now stripped at build time by adding `reset-*.sh` to `.dockerignore`. Operators run them from the host checkout (where the scripts still live and the guard still applies).

---

## [0.4.0] - 2026-03-20

Aligns with svelte-adapter-uws 0.4.0, svelte-adapter-uws-extensions 0.4.0, and svelte-realtime 0.4.0.

### Breaking Changes

- **`hooks.ws.js` must export an `unsubscribe` hook.** Required by svelte-realtime 0.4.0. Without it, presence and cursor cleanup only happens on socket close, not on topic drop. Our implementation delegates to `presence.hooks.unsubscribe()`.
- **`close` hook signature changed.** The adapter now passes `{ platform, subscriptions }` instead of just `{ platform }`. Our hook now forwards the full context object to `presence.hooks.close()` and `cursor.hooks.close()` instead of destructuring.
- **Removed bare `export { presence, cursor }` from `hooks.ws.js`.** These module-level re-exports did nothing. All hook wiring is now explicit through named hook functions.
- **`cursor.remove(ws, platform)` replaced with `cursor.hooks.close(ws, ctx)`.** The extensions 0.4.0 cursor plugin exposes a `hooks` helper. Direct `.remove()` calls are replaced with the hooks pattern.
- **Dependency versions bumped.** `svelte-adapter-uws` from ^0.3.8 to ^0.4.0, `svelte-adapter-uws-extensions` from ^0.1.9 to ^0.4.0, `svelte-realtime` from ^0.1.7 to ^0.4.0. All three must be upgraded together.

### Added

- **`unsubscribe` hook** in `hooks.ws.js`. Fires the moment a client drops a topic (page navigation, stream teardown). Cleans up presence for that topic immediately instead of waiting for the socket to close. Users disappear from board presence bars the instant they navigate away.
- **Cursor snapshot on subscribe.** `cursor.hooks.subscribe()` is now called in the `subscribe` hook. When a user joins a board, they receive the current cursor positions of everyone already on that board instead of waiting for the next movement from each user.
- **Circuit breaker for Redis** via `createCircuitBreaker()` from `svelte-adapter-uws-extensions/breaker`. Wraps presence, cursors, pub/sub bus, and rate limiting. After 5 consecutive Redis failures, the breaker trips and operations fail fast. Probes again after 30 seconds. The app stays functional without Redis, just without cross-instance features. State changes are logged to the console.
- **`ctx.batch()` for arrangement actions.** Tidy, rearrange, shuffle, and group-by-author now publish all note updates plus the activity event in a single `ctx.batch()` call. Reduces Redis pub/sub round trips from N+1 to 1 when running multiple replicas.
- **`ctx.batch()` for cleanup cron.** Stale board deletions are published in a single batch instead of one-by-one.
- **Postgres advisory lock on cleanup cron.** With multiple replicas, only one acquires `pg_try_advisory_lock(900001)` and runs the cleanup. The others skip the tick. Prevents duplicate deletes and duplicate event broadcasts.
- **`tryAdvisoryLock()` and `advisoryUnlock()` in `db.js`.** Non-blocking advisory lock helpers. Return `true` immediately in dev mode (no Postgres) so crons run normally without a database.
- **Input validation guard for update payloads.** `validateBoardFields()` and `validateNoteFields()` now reject `null`, strings, arrays, and other non-object values with a clean `VALIDATION` error instead of throwing a raw TypeError.
- **First-load hint in dev mode.** A Vite plugin logs `[demo] First page load compiles all modules on demand -- expect 5-10 seconds. Subsequent loads are instant.` at server start so developers know to expect a slow first render.
- **Docker Compose runs 2 app replicas** again (was temporarily set to 1). Exercises the Redis pub/sub bus and advisory lock in production.

### Fixed

- **Startup race between migration and `ensureBoard`.** Previously, the `ALTER TABLE` migration and `ensureBoard('stress-me-out')` fired concurrently. If `ensureBoard` hit the database before the migration finished, it would fail with "column last_activity does not exist". Migration now completes before `ensureBoard` runs.
- **Dead migration code removed.** The `UPDATE board SET last_activity = created_at WHERE last_activity = created_at` query after the ALTER TABLE was a leftover from the initial backfill. It was a no-op since the column already existed with `DEFAULT now()`.
- **`moveCursor` called with undefined boardId.** The Canvas component could fire `moveCursor(undefined, pos)` if a pointer event fired before `boardId` resolved from route data. Added a `!boardId` guard in `flushCursor()`.
- **Stale E2E assertions.** `e2e/home.spec.js` expected "Sticky Notes" but the UI says "Svelte Realtime Demo". `e2e/board.spec.js` navigated home by clicking "Sticky Notes" text, now uses `a[href="/"]` which works regardless of viewport size.

### Under the Hood

- All arrangement actions (tidy, rearrange, shuffle, group-by-author) produce the same events in the same order. The only change is that they are sent as a single batch frame instead of N+1 individual publishes. No client-side changes needed.
- The `close` hook now delegates to `presence.hooks.close()` and `cursor.hooks.close()` instead of calling `presence.hooks.close()` and `cursor.remove()` separately. Same behavior, uses the standardized hooks pattern from extensions 0.4.0.
- The `subscribe` hook now calls both `presence.hooks.subscribe()` and `cursor.hooks.subscribe()`. Previously only presence was wired up. The cursor hook is a no-op for non-cursor topics.
- The circuit breaker has zero overhead when Redis is healthy. It only changes behavior after 5 consecutive failures.
- The advisory lock uses `pg_try_advisory_lock` (non-blocking). If the lock is held by another replica, the cron returns immediately without querying for stale boards.
- The `assertPlainObject` guard runs before any field access in `validateBoardFields` and `validateNoteFields`. No performance impact on valid payloads.
- Package version bumped from 0.0.3 to 0.4.0 to align with the upstream stack.

---

## [0.0.3] - 2026-03-17

### Added

- Sort boards by online user count on the home page (most active first)
- Fix drag snap-back after note release

## [0.0.2] - 2026-03-16

### Added

- Mobile optimizations (touch drag, responsive navbar, double-tap create)

## [0.0.1] - 2026-03-15

### Added

- Initial release: collaborative sticky notes with real-time sync
- Board CRUD with 1-hour TTL and automatic cleanup
- Note operations (create, edit, drag, delete, color, z-order)
- Undo/redo with history tracking
- Presence tracking (global and per-board)
- Live cursor overlay with Canvas 2D rendering
- Activity ticker (ephemeral, latest merge)
- Board settings (title, background color)
- FAB menu (tidy, rearrange by color, shuffle, group by author)
- Batch SQL for arrangement actions
- Rate limiting (100 RPCs / 10s, drag/cursor excluded)
- Identity system (random name + color, cookie-based)
- Redis-backed pub/sub for multi-instance deployment
- PostgreSQL + in-memory dual database implementation
- E2E test suite (Playwright)
- Docker Compose deployment with certbot TLS
- 1000-cursor stress test
