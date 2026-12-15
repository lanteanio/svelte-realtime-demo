# Development and testing

Run commands from the repository root after [installing the demo](../README.md#run-it-locally).

## Run a production build locally

Stop Vite and keep the local services running. Start the server on loopback
with production diagnostics settings and a fresh webhook secret for this run.

```bash
npm run build
HOST=127.0.0.1 NODE_ENV=production \
  DEMO_NEWS_WEBHOOK_SECRET=$(node -p "require('node:crypto').randomBytes(32).toString('hex')") npm start
```

Visit [the readiness check](http://127.0.0.1:3000/readyz) and check that
PostgreSQL, Redis and Jobs report `ok`. Use Chrome or Firefox for this run.
WebKit, the engine of Safari, does not store the Secure identity cookie over
plain http, so every page load there is a new visitor. For a public
deployment, configure persistent secrets and TLS as described in the
[deployment guide](deployment.md).

## E2E tests

Start Docker before running `npm test` or any browser tier. Each run starts
disposable PostgreSQL and Redis containers even if your development server
uses existing services. After `npm ci`, install Playwright's browsers. Repeat
the install when Playwright changes. On Linux the system dependencies may
require administrator privileges.

```bash
npx playwright install --with-deps chromium firefox webkit msedge
```

On Windows and macOS with system dependencies already installed, you can
install just Chromium with `npx playwright install chromium` for everyday runs.

Set `E2E_BROWSER` to choose the browser for the `main` and `isolated` projects:
`chromium` (default), `firefox`, `webkit` or `msedge`. Server-focused tiers
(`cluster`, `stress`, `destroyer`, `field`, `admission` and `resilience`) stay
in Chromium.

```bash
E2E_BROWSER=firefox npm run test:e2e
E2E_BROWSER=webkit npm run test:e2e:main
E2E_BROWSER=msedge npm run test:e2e:isolated
```

Playwright's WebKit build is close to Safari, not Safari itself. The local
harness fronts `main` and `isolated` WebKit runs with an ephemeral loopback TLS
proxy so the `Secure` identity cookie behaves as in production without relaxing
application cookie flags. Browser tests emit no sound: Firefox starts with
`media.volume_scale` set to `0.0`, and because WebKit has no equivalent mute
switch, run WebKit inside a Linux container on a desktop machine.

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
- One spec per demo page (see the [gallery](gallery.md))
- 1000-user cursor stress test
- Presence-only destroyer (ramp to 10K, find the connection ceiling)
- Cursor destroyer (ramp with live cursor movement)

The 10K ramp uses a local load build. A deployable build admits at most 80
live sockets per source per worker. With four replicas, one address reaches
at most 320 sockets, and fewer if the proxy distributes them unevenly.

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

CI runs the safe verification gate, the complete functional cluster tier, the admission tier, and a cross-browser smoke set (board, cursors, uploads, offline, shooter) in Firefox and WebKit on every push and pull request. Every night, CI runs the full `main` and `isolated` tiers in Firefox, WebKit and Edge. The cluster job starts four replicas, fails on any assertion failure, and retains failed-test traces, screenshots, videos and the HTML report for 14 days as the `cluster-failure-evidence` artifact. Its timeout is 35 minutes.

Set `E2E_CLUSTER_REPLICAS=4` when running the cluster or diagnostics tier to start four isolated app processes (the default is two). The arena four-replica spec checks explicit interest-exit removals and re-entry on each process, using distinct loopback origins. It also checks that the received set stays bounded after panning. This exercises the shared Redis authority and relay topology; it does not emulate Linux SO_REUSEPORT socket distribution.

The normal target is always a dynamically allocated loopback port. The safe gate also starts a fresh, collection-enabled instance for the browser field-performance and HTTP contract tests. Run that stage alone with `npm run test:e2e:field`. Other `_*.spec.js` probes run only in the explicit diagnostics project, including probes whose filenames end in `.cluster.spec.js`. Select one with `npm run test:e2e:diagnostics -- _mp-cursor-trailing-probe.cluster.spec.js`; the harness supplies separate replica targets. Functional cluster assertions remain in the cluster gate, including `cluster-probe.spec.js` and `cluster-bugs-probe.spec.js`. To point a low-level Playwright command at a remote test environment, set both `BASE_URL` and `ALLOW_REMOTE_E2E=1`; without that opt-in the configuration refuses any non-loopback host. Never enable the opt-in for production.

### Checking checkout during a storage outage

Run `node scripts/run-local-e2e.mjs main demos-checkout.spec.js` with Docker
running. The browser test sends the demo's Redis breaker notices through the
live socket while the database stays available. It checks that no order or
reset leaves the tab while that action is paused, even if the visitor opened
the reset dialog before the outage.

The status message gives one local retry time per outage. Passing that time
does not enable the buttons. Recovery enables them without moving focus or
submitting an order. The test counts changes to the polite live region and
checks the fallback text for an unknown message key.

### Observing a board for an hour

The main suite includes the [three-minute board traffic check](../FEATURE-QUALITY.md#board-traffic-during-sustained-movement). Run `npm run observe:board-hour` separately to watch two Chromium visitors on a disposable board across two local replicas. This command uses the shipped connection limits and accepts only loopback targets.

The visitors edit notes, move their pointers and check the roster. A blank tab covers the second board for ten minutes starting at minute 20. Its observer disconnects so Chromium can actually hide the page. The board records its hidden duration and must resume in the same document with the latest edit. At minute 45 the first browser goes offline while the second edits, then reconnects and catches up.

The command records roster counts, frame intervals, main-thread time, heap use, DOM counts and socket opens in `test-results/board-hour-*.jsonl`. Each minute covers the attached browsers. The returning tab reports the hidden interval separately. If a visible peer disappears from the roster for 15 seconds, the run fails and keeps recording. A stale roster during setup or recovery stops the run. Set `BOARD_HOUR_MINUTES=1` for a short setup check that includes one brief tab switch and a reconnect. Only the default run covers all 60 minutes.

If a timed edit fails on the author's page, the report adds an `edit-failure` record before the assertion stops the test. It includes the edit number, the time and the connection and health indicators on each attached page. A detached tab has a null sample. The record omits note contents and socket close reasons.

Each visible browser must keep its mean and 95th-percentile frame intervals at or below 50 ms and spend less than half the minute on main-thread work. After ten samples, the check compares the lowest heap use, DOM node count and listener count from the first and last five samples. Each must stay below twice its initial low. This catches large sustained increases while allowing temporary allocations between garbage collections.

Reattaching Playwright can add listeners and heap usage to the second tab. If a count jumps on return, compare it with a blank page using the same tab switch and locator actions. Check whether it keeps growing during the following foreground minutes. A stable count after a single jump and a steady increase during ordinary edits call for different investigations.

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
