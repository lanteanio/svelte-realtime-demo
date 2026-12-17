# Development history for the 0.6 prerelease

These notes preserve the individual changes since the first 0.6 preview. Some intermediate versions and implementation choices were superseded during development. For current upgrade steps, use the [changelog](../CHANGELOG.md#unreleased).

## Application and operations

### Added

- Kanban and the collaborative editor rotate to new document topics at 02:00 UTC,
  at 448 KiB of retained state or at 7 KiB of sync history. Redis blocks late snapshot
  writes and a reconnect discards edits to a previous document. All visitors on one
  IPv4 address or IPv6 /64 share 128 KiB per 10 seconds across the two demos,
  replicas and tenant scopes.

- Kanban and the collaborative editor limit updates to 8 KiB, retained document state to 512 KiB and
  each visitor to 64 KiB of writes per 10 seconds. A refused edit reloads the shared state without
  discarding unrelated drafts.

- Browser discovery and touch checks exercise the routes without requiring duplicate Markdown rows
  or fixed per-page control counts.

- The README starts with a two-tab example and local setup. Separate guides cover deployment,
  recovery, configuration, limits, and testing.

- The phone color picker gives each swatch its own column so adjacent buttons cannot cover one
  another.

- Ops explains per-replica publish rates and background activity. The Jobs demo skips periodic list
  and stats queries when nobody on any replica is watching.

- Gallery presence failures carry the same private connection and request references as malformed
  message warnings. A replay checks that ordinary connection and cursor traffic stays silent.

- Each network address can retain 96 notes and 128 KiB on the shared example board. Other addresses
  can still add notes after one reaches its limit. PostgreSQL deployments require
  `013_protected_board_share.sql`.

- The host sampler reads the running app's metrics settings and connects over loopback with TLS
  verification for the deployment hostname.

- The environment reference distinguishes Compose inputs, custom environment files, deployment
  overrides and direct server settings.

- The Compose setup covers production passwords, webhook and lobby secrets, privacy noise, metrics
  access and the optional admin token.

- The local production build instructions bind the server to loopback, set `NODE_ENV=production` and
  generate a temporary webhook secret.

- `dev.env.example` pairs local PostgreSQL and Redis containers with the development server. Redis
  is required for WebSocket admission and cron leadership even on a single worker.

- `npm run migrate` reads `DATABASE_URL` from the project's `.env` file when the shell does not
  supply it.

- `npm run siblings` installs the committed heads of the adapter, extensions and realtime checkouts
  beside this one as packed tarballs, without changing `package.json` or the lockfile. `--status`
  shows what is installed and `--cut-only` prints the tarball paths for `npm run qualify`.

- Forget me pins the visitor shown by the live connection across retries, confines other known
  sockets after an uncertain session deletion, and reports when the browser could not confirm cookie
  removal.

- The jobs demo records a PostgreSQL submission receipt for 10 minutes and can recover a lost reply
  using the same key and settings. Scheduled cleanup leaves live receipts available once older
  workers have drained. New submissions share limits of 32 per visitor scope, 128 per network
  address and 2,048 across the deployment. Temporary identities share the 32-submission network
  allowance and can recover their receipts while the same connection remains open.

- PostgreSQL migration `007_demo_jobs_anonymous_identity.sql` (now required by readiness and
  deployment checks) qualifies legacy ownerless `simulate-work` rows and keeps rolling-deploy older
  writers qualified, while leaving keyed or ambiguous historical rows unqualified.

- Forget me now erases a visitor's submitted jobs, durable submission receipts, and job idempotency
  records in every scope, querying PostgreSQL directly even while the task runner is stopped for an
  additive schema mismatch and answering `FORGET_INCOMPLETE` if PostgreSQL cannot service the
  erasure or ambiguous legacy rows remain.

- Metrics scrapes report the scheduled notification queue's depth, serialized payload bytes and
  oldest overdue time across replicas. One slow activity write no longer holds up the other due
  pushes.

- Chat room cards show live occupancy as members join and leave.

- Custom chat rooms reserve shared creator and cluster capacity. Workers renew occupied rooms, and
  each scheduled purge removes up to eight messages from each of four rooms. The private metrics
  endpoint reports chat occupancy, retained bytes, refusals and purge backlog. For connections with
  a session cookie, Forget me removes the visitor's chat budget association. Shared network charges
  remain in place.

- Optional field-performance collection uses native browser metrics and shared Redis aggregates with
  a 32-day expiry and no visitor identifiers, URLs, content, raw IPs or per-visit timestamps. It is
  disabled by default and exports daily LCP, INP and CLS distributions with device, connection and
  missing-geography coverage. The offline validator reports segmented p75, eligibility and missing
  coverage.

- Backup restore verification uses pinned local images and isolated memory-backed databases,
  validates restored archive data, compares ownership and application role memberships against the
  current source, and records results without retaining role password hashes.

- `scripts/host/check-disk-capacity.sh` reports when disk usage crosses the planning or urgent
  threshold, and the README lists read-only commands for finding what uses the space before any
  cleanup is approved.

- The README documents the host firewall for IPv4 and IPv6, Docker ingress and SSH settings, with
  the canonical rules in `scripts/host/` and checks to run after a restart.

- The README covers host sampling: bounded windows, traffic comparisons, on-demand access checks and
  an external readiness check.

- The README has a runbook for a host maintenance restart, covering outage approval, what must be
  recoverable first, and kernel, container, TLS and WebSocket checks afterwards.

- Board visitors can undo their own note deletions for 30 seconds. Server-owned receipts restore
  notes for everyone, survive reload, and refuse expired, replayed or conflicting restores.

- **Official ecosystem links at the demo front door.** The README now identifies   the GitHub owner,
  canonical documentation, hosted demo, and the ecosystem-owned   `svti.me` runtime-help redirect
  domain.

- **A page that provably never loaded its client bundle is reloaded once, instead of failing the
  run.** Two things keep this a recovery rather than a way of making a real failure quiet. It fires
  only on a *fact* - a failed `/_app/` script request or a dynamic-import error - never on a bare
  timeout, so a genuine 15-second connect stall still fails exactly as loudly as before; and a page
  whose bundle never ran has no client-side state to lose, so the reload is safe even mid-test,
  since anything the spec established is either server-side and survives or was never created. Every
  reload logs `[ws-rehydrate]`, on both the recovery and the give-up path, so a rising rate stays
  visible rather than becoming the new invisible flake. The budget is one reload
  (`WS_HYDRATE_RELOADS`): a transient clears on the first, and a second would only paper over
  something persistent. Covered in both directions - a one-off dead bundle recovers and the run
  continues; a persistent one spends the budget and still fails with the asset named.

- **A failed peer wait now names which side lost the join.** `waitForPeers` reported only `Expected
  1, Received 0`, which is equally true of five states that have different causes and different
  owners, so every occurrence cost a manual re-derivation from screenshots. It now dumps both
  rosters and names the shape: one side blind (the join did reach the room, since the other side
  holds it, so one direction of the fan-out was lost), both sides blind, a side not rendering its
  own entry (identity or hydration, not delivery at all), entries present but carrying a name that
  does not match, or a roster that converged after the budget expired and is therefore latency. The
  roster reader is shared with the presence probe instead of duplicated. A regression test forces
  the failure and pins *which* side the verdict blames: a description that is only ever read when
  the suite is already red gets believed, and asserting the word "asymmetric" alone passes happily
  with the two sides swapped.

- **Destructive demo controls ask first.** Nine controls wipe state that every visitor of a public
  demo shares (`checkout` reset, `collab-editor` clear document, `counter-resume` reset, `effect`
  clear feeds, `jobs` clear, `pressure` clear shed log, `schema-evolution` reset, `todos-rollback`
  clear all, `upload` clear files). Flash sales asks inline before a reset and Forget me has its own
  prompt. Each of the nine routes through `$lib/confirm-destructive`, which appends one shared
  warning to a caller-supplied question, and each moved from `btn-ghost` to `btn-outline btn-error`
  so the dress matches the consequence. The e2e suite gained `confirmAndClick` /
  `dismissConfirmation` helpers that assert the dialog's type and text, so a control that silently
  loses its gate fails loudly instead of being auto-dismissed into a no-op.

- **`/demos/arena` shows the boundary it is about.** The viewport grew from 640x420 to 900x600 so
  the 420-unit cull rim and the complete 300-unit LOD ring are both on screen, with both drawn as
  camera-centred rings plus a legend; the old view sat entirely inside the cull circle, making the
  demo's defining boundary invisible. Touch devices get a d-pad that feeds the same held-direction
  set the keyboard uses, so a held button moves continuously and diagonals work.

- **A privacy submission that vanishes now says whether the aggregate ever published.** The raw
  count failing to move is compatible with two faults that have different owners, and the message
  named neither: the aggregate never published, or it published a value that did not contain the
  submission. The page sets `submittedScore` only after `submitMood` resolves, and the helper
  asserts the resulting note before it starts polling, so by the time the poll fails the server has
  accepted the write. What was missing was the frame. `submitMood` now marks the raw aggregate's
  topic before the click and reports what arrived after it: `NEVER PUBLISHED` when no frame reached
  the topic, or `PUBLISHED` with every frame that arrived, which is what separates a reducer that
  skipped a submission from a page that failed to apply one it was given. The topic is resolved from
  the server's own reply rather than held as a constant, so a rename fails the test instead of
  leaving it asserting about a name nothing publishes to; a reconnect that leaves a stale unanswered
  request in front of the answered one still resolves to the answered one. The report refuses to
  answer where it cannot: an intercepted socket, a record installed after the socket opened, or a
  stream whose reply never named a topic, the last of which names the streams that did. The
  enrichment path is exercised rather than reasoned about: a test freezes the readout the poll reads
  while leaving the socket alone, which stages the one fault a count cannot tell from a publish that
  never happened - the write is accepted, the frames arrive, and the page does not apply them - and
  then asserts the verdict is the published one and names the three readings it must not reach.
  Freezing in the DOM rather than intercepting the socket is the point, since a routed socket is the
  arrangement the report declines to speak for and would make the verdict under test unreachable.
  Naming only the newest payload collapsed a third question into those two, because a value that
  never moved and a value that moved and was then replaced by a later publish present the SAME last
  frame, and those are a reducer fault and an ordering fault respectively. The report now prints
  every frame since the mark, oldest first, and says which shape it saw: the payload CHANGED across
  them, so the page ends on the last value listed rather than on an update that never came, or every
  frame carried the SAME payload, so the topic republished a value that never moved. Runs of one
  repeated payload collapse to a single counted line, so forty identical frames read as one line
  instead of burying the distinction in output that looks like the noise it is. Three refusals keep
  it inside what it actually holds: a record retaining no payload reports not knowing rather than
  throwing inside the failure it is explaining, a list that has lost frames past its cap says it
  begins mid-sequence, and a truncated list of identical frames declines `the value never moved`
  outright, since sixteen frames out of forty are no evidence about the other twenty-four. The
  frames sit in a fixed sixteen-slot ring rather than a growing list, because payloads are held by
  reference and this runs per frame on every spec that watches the wire: uncapped, one hot topic
  kept 26 MiB reachable over 200k frames, and a list that shifts at the cap costs about 10% of the
  per-frame fold where the ring lands inside the noise.

- **A page with no client now names which of three faults it hit.** `PAGE LIKELY NEVER HYDRATED` was
  one hedged sentence covering three faults with three different fixes, and only one of them is
  helped by the recovery reload: the entry chunk never arrived, it arrived and the client never ran,
  or the document came back without a client in it. The wait already watched for failed requests; it
  now records the entry chunk's *response* too, and a successful one is evidence in its own right.
  `BUNDLE DELIVERED, CLIENT SILENT` names a 200 that arrived with no socket constructed, which
  excludes the network and tells the reader a reload will not help. `BUNDLE NEVER REQUESTED` names a
  document that never asked for a client at all, which is a fault in what was served rather than in
  the network under it. The proven wording and the reload it gates are untouched, because only proof
  of a *delivery* failure may trigger a re-fetch. Both new readings are covered by tests that
  produce the condition rather than describe it - an entry chunk fulfilled as empty JavaScript, and
  a document fulfilled without one - and each asserts the two verdicts it must not reach. The
  fallback reads its evidence defensively: this code runs only when something is already broken, and
  a reporter that throws while reporting replaces the evidence with a stack trace about itself. One
  of those three could be reached dishonestly, and now cannot. The record was armed inside the
  connection wait, but every ordinary call site navigates first and waits second - and `page.goto`
  resolves on load, by which point the entry chunk has been requested and answered. A record armed
  there sees no chunk traffic whatsoever, which is indistinguishable from a document that never
  asked for a client, so the reading that named the document was reachable on a perfectly healthy
  page. The record now states its own reach: it is page-scoped, armed alongside the wire record
  wherever that is armed before a navigation, and it marks itself as having watched the document
  commit. Only a record that did so may name what was served; one armed afterwards reports that the
  answer is UNKNOWN and says why, which is the same refusal the subscription report already makes.
  The refusal is no longer the end of the story at the ordinary site, because the record's blindness
  was never the document's: a page's resource timeline is written by the browser per document
  regardless of who is watching, and its markup says whether a client was referenced at all -
  measured on this app, the reference is an inline bootstrap script, not a script tag or a
  modulepreload link, and the detector counts all three shapes. A late-armed record now reads that
  evidence and names one of the three owners anyway: the timeline shows the entry chunk delivered
  (`BUNDLE DELIVERED, CLIENT SILENT`, with the status), shows it requested and never delivered
  (`ENTRY CHUNK FETCH FAILED` - which explicitly does not gate the recovery reload, since only a
  failure the record saw itself may spend that budget), or the document holds no client reference
  and no fetch (`BUNDLE NEVER REQUESTED`, read from the document itself). The hedged UNKNOWN
  survives only where the second source is also dark - an erased or illegible timeline under a
  referenced client - and a test produces that state too, by erasing the timeline, so the fallback
  is pinned as a refusal rather than a default. All three owners are produced at the ordinary
  navigate-first ordering by tests, each excluding the readings it must not reach, and the harvest
  itself cannot throw while reporting.

- Documented the optional `HEAP_SNAPSHOT_DIR` setting in `.env.example`.

- **The schema-evolution page shows what the migration does, and a phone sees the demo instead of a
  wall of prose.** Both panels render identical rows - same labels, same values, same dot colours -
  so the only visible difference was a badge, and the visitor was asked to verify that a migration
  ran without ever seeing what it transformed. The page now shows a v1-shaped row beside the row
  `migrate[1]` turns it into, produced by the real `v1ToV2` on the server rather than written out by
  hand, so it cannot drift from the code it documents. And at 320-360 the first screen held the
  heading and seven lines of inline-code-heavy prose and nothing else - no panel, no counter, no
  button - so the page failed the glance test on the harshest rungs; the intro is clamped to three
  lines there, with the rest one tap away, and a live counter now crests the fold. Pinned as exactly
  that: without the clamp the first counter sits 175px below it.

- **The demo switcher is grouped, and the narrow one says which way it continues.** Thirty-four
  entries sat under a single faded "DEMOS" label in an order that is pedagogical rather than
  alphabetical, with labels mixing concepts ("Idempotency"), API names ("live.effect") and products
  ("Ops dashboard") - so finding a demo was a linear read of up to 34 rows whose ordering principle
  was invisible, spanning four scroll-screens on a phone. Six group labels now name the districts
  that order already had; every group is a contiguous run of it, so nothing moved, which is the part
  the spec pins. Below 1024 the switcher is a horizontal strip several viewports wide with no
  scrollbar, where the only hint that more existed was whether a label happened to be cut mid-word
  at the edge - an accident of viewport width against label widths, so a phone visitor could read
  three items as the whole catalog. The strip now measures its own scroll position and fades the
  edge that continues, on both sides, and stops fading at the end rather than promising more
  forever.

- **`/demos/notifications` marks the pushes that actually crossed the cluster.** The activity log
  named the worker that handled each step, which tells you a schedule and its fire landed on
  different workers but says nothing about the one thing the connection registry exists to do: carry
  a push to a recipient connected somewhere else. A cross-instance delivery looked exactly like a
  same-instance one, on the demo whose success line is "observe the cluster registry wiring". Each
  entry now carries the path the push took - `relayed via cluster` with the owning instance when the
  recipient was elsewhere, `same instance` when no hop was needed. `live.push` chooses that path
  internally and reports only the reply, so the page asks the registry the same question the push
  will ask. The comparison is against the registry's own instance id, deliberately: the registry
  mints an id unrelated to the leader's and writes that one into every connection row, so measuring
  a lookup against `leader.instanceId` would compare two unrelated random strings and label every
  recipient remote - including on a single-instance dev box, where no hop is possible at all. The
  two e2e tiers assert opposite values on the same badge, `same instance` where both tabs share one
  server and `relayed via cluster` on the two-replica tier, so no fixed label can satisfy both.

- **The arena minimap draws the camera's interest circle, completing the world overview.** The map
  already showed the world rect, the received dots and the current viewport; the fourth thing the
  overview needs was missing, and it is the one carrying the demo's actual claim. The circle is the
  same 420-unit boundary the scene draws around the camera, now at world scale, so the gap between
  it and the 2400x1600 frame is visibly everything the cull throws away - which is the contrast the
  map exists to make. It follows the CAMERA rather than the entity, so in spectate it separates from
  your own dot exactly as the culling does. The pin derives the map's scale and the advertised
  radius from the page itself rather than restating 2400x1600, 180x120 and 420 in the test, since a
  test carrying its own copy of those numbers agrees with a resized map that has quietly become
  wrong; it then asserts the circle sits on the camera while the dot stays on the entity, which a
  circle pinned to the entity cannot satisfy.

- **`/demos/privacy` names which round its counts belong to, so a window boundary stops reading as
  lost submissions.** Every number the demo publishes is scoped to a per-minute tumbling window, and
  nothing identified which window a reading came from. When the round tumbled while the raw
  aggregate was being waited on, the count restarted from zero and the wait failed with `Expected: >
  1  Received: 1` - a message that fits four lost submissions and a healthy new window equally well,
  and that lands in a spec the failing change never touched. `roundInfo()` now returns `roundId`,
  the tumbling window index both aggregates use, and the page carries it as `data-round-id` on the
  existing round hint; there is no visible change, because a window index is not something to put in
  front of a visitor reading a sentence about contributors. The endpoint derives the id, the
  contributor count and the countdown from a single clock reading, so it cannot report one round's
  id beside the next round's remaining seconds. The e2e helpers read the round before the count on
  every poll, so a value read after the boundary can no longer settle an assertion that began before
  it: a crossing is raised as its own condition naming both windows, a sequence that spans one is
  retried in the next window, and a caller whose subject does not span it records the crossing on
  the run rather than failing. Widening the fresh-round margin was rejected - a minute is a hard
  ceiling on what fits in one window and the sequence has no bounded cost, so the boundary has to be
  handled rather than out-run. The crossing itself is now staged on every run instead of waited for,
  since one that arrives at most once a minute is otherwise exercised only by luck.

- **`/demos/chaos` pins the run you just watched, so determinism is something you can see instead of
  something you have to remember.** The page's own reproducibility exercise asked visitors to stop,
  restart, and "watch the same pattern emerge" - a check that required memorising a 60-cell random
  sequence, which nobody can do. A stopped run now stays pinned above the live strip with its own
  seed and drop-rate caption, and both rows always lay out the full 60 slots, so a re-run with the
  same seed repaints the pinned row cell for cell and a different seed visibly diverges from the
  first decision. A refused start is no longer silent: the server's reason ("Invalid seed") appears
  under the controls, instead of a dead button that cannot be told apart from a broken demo or a
  server that is down, and it clears on the next attempt. The decisions header wraps as two whole
  blocks rather than two colliding columns - at 320 and 360 the label and the counters interleaved
  into one garbled line. The seed field asks for the numeric keypad, and "random seed" wears the
  same bordered chip as the presets beside it instead of rendering as unpressable plain text.

- **`/demos/privacy` is reachable alone, honest about its own numbers, and leads with the action.**
  The demo's headline behaviour needed three distinct contributors, and its only remedy was "open
  two more browsers" - impossible on a phone, where incognito windows cannot share a screen. An "Add
  2 simulated contributors" control now brings two openly-labelled stand-ins into the round; they
  publish ordinary events under their own ids, so k is crossed by the same gate the page is teaching
  rather than around it. The phone-first fold is fixed too: a one-line lede leads and the nine-line
  mechanism paragraph collapses behind a disclosure, so the mood picker is the first thing on screen
  instead of a wall of spec text. Three accuracy fixes: the protected caption stated its point
  ("noise is added to the average and to the submission count alike - which is why the count reads
  2.7"), the round hint now credits the demo-only `roundInfo()` endpoint for the
  distinct-contributor number instead of the raw aggregate, which only ever exposed an event count,
  and the reset countdown ticks every second between its 5-second polls instead of freezing and
  jumping five at a time beside a privacy guarantee. Mood labels became visible text and accessible
  names rather than hover-only titles.

- **`/demos/arena` gets a minimap, a ground grid, a legend and a pan pad.** A minimap in the corner
  shows the world frame, the camera window, and the entities the client is actually receiving -
  deliberately only those, because drawing the culled rest would forge the very thing the demo
  exists to show; the dark remainder IS the culling. A 300-unit grid gives empty stretches motion
  parallax and makes 2400x1600 legible as distance. The three fill colors finally name themselves
  (you / NPC / another visitor), and the stale freshness swatch carries alpha on its fill instead of
  the whole chip, so its border survives the dark theme where a quarter-opacity dot vanished.
  Spectate's pan controls become a real d-pad (up above down, button-sized, 44px floor on coarse
  pointers) instead of four undersized buttons in a row with up and down side by side - and the
  arrow/WASD keys that just moved the world no longer go silently dead in spectate: they pan the
  camera, with center reports throttled and a trailing report so the cull settles where the camera
  stops.

- **`/demos/notifications` shows the cluster wiring it only used to mention.** Every activity entry
  now names the worker that handled that step (the same instance identity the cluster-cron page
  teaches, stamped server-side in one place), so on a multi-replica deployment a schedule and its
  fire visibly land on different workers - the hop between their ids is the cluster connection
  registry at work, stated in a note beside the log. During a live push the sender no longer stares
  at a silent "Sending..." for up to eight seconds: a line names who it is waiting for and counts
  the reply window down. The message field gains a real label like its two siblings, the schedule
  slider states its 30-second domain before anyone drags to find it, the scheduled row's
  time-critical Cancel gets real button chrome at ack-button size instead of ghost btn-xs, and the
  empty states rise to readable contrast.

- **`/demos/counter-resume` runs its own experiment on any browser and any pointer.** The demo's
  central event - a dropped connection - was reachable only through "DevTools Network -> Offline", a
  Chromium-desktop recipe; a "Drop the connection (10s)" button now severs the socket in-page (via a
  shared `$lib/simulate-offline` module extracted from the offline demo, which migrates to it
  unchanged), counts the outage down, and restores itself, so the freeze-then-one-frame-catch-up is
  a single tap everywhere. While the connection is down the page says so: the status word became a
  colored badge, and an "offline for Ns" line counts the outage instead of leaving a dimmed frozen
  number as the only signal. The ledger stopped rebuilding its entire DOM once per second - rows
  were keyed by list position plus value, so every prepend changed every key; they are entry-keyed
  now, pinned by a test that holds a row's DOM node across ticks. Ledger timestamps carry
  milliseconds, so two ticks landing in the same wall-clock second read as delivery jitter rather
  than as the sequence anomaly the gap badge exists to flag. Reset states that it resets the one
  counter every visitor shares, and both controls clear the 44px floor on coarse pointers.

- **`/demos/phases` logs every attach transition.** The attach machine now writes a timestamped
  transition log under the badge - and because the page subscribes before its own auto-attach,
  `initialized -> attaching -> attached` is on the record for every page load, making the phases
  that resolve faster than a badge can flicker observable for the first time (the old copy told
  visitors to "watch the badge cycle after a reconnect", an instruction the page offered no way to
  execute; the copy now invites the Detach/Attach drill the log actually records). The fail-midway
  proof no longer depends on a number staying still: the failure path states outright that the first
  publish was buffered and retracted, with the unchanged count. Detach wears button chrome while
  enabled instead of ghost text next to a chrome-heavy disabled Attach, an attach failure explains
  itself with a retry hint instead of a raw code, the redundant "0 entries visible." line yields to
  the empty state, and "resume-grace window" gets its gloss plus a link to the counter-resume demo
  that teaches it.

- **`/demos/shooter` works on every input, acknowledges every shot, and lets the cap be felt.**
  Touch visitors get the same four-way movement pad the arena demo grew (now a shared `MovePad`
  component both games render; arena's markup and testids are unchanged), and keyboard visitors get
  a fire path - Space or Enter shoots toward the nearest rendered target, so the demo's single
  success action no longer requires a pointing device. Every fire draws an immediate info-colored
  receipt ring at the aimed point, distinct from the warning-colored muzzle flash and impact spark,
  so a click during high slider lag reads as "received, queued" instead of dead. The latency slider
  now runs to 600ms with the 400ms cap marked on the track: past the mark the rewind clamps and
  aimed shots start missing, which is the only way a cap teaches itself (the old prose promised hits
  across the whole range, which the extension makes deliberately false, and was rewritten). The
  score card shows your own hp - the victim half of `onHit` was previously invisible - a small "you"
  label rides your dot so the first shot's aim is not a guess, and the intro says "click inside the
  arena" now that "range" only ever means the slider.

- **`/demos/offline` demonstrates itself without DevTools.** A first-time viewer on a live
  connection saw the queue stay 0 and nothing of the offline -> reconnect -> dedup story, because
  the interesting behavior only happened if you manually toggled DevTools offline. Added an in-page
  **Go offline / Reconnect** toggle (plus a live offline/online banner and guiding copy): it drops
  the live socket - the same transition that arms the realtime queue - and blocks reconnection with
  a temporary `window.WebSocket` stub until Reconnect, so posts made in between queue in IndexedDB
  and replay exactly once on reconnect, visibly, in one click. Uses only supported client behavior
  (the adapter client already drops on the browser `offline` event and reconnects on `online`);
  `maxReconnectAttempts` defaults to Infinity, so the blocked reconnect loop can never wedge into a
  terminal state, and the block is torn down if the viewer navigates away mid-simulation. A new
  `demos-offline.spec.js` case drives the toggle end to end (queue two posts, reconnect, each lands
  exactly once). This is a demo affordance; a first-class client-side simulate-offline primitive is
  the proper long-term home.

- **`/demos/ops` now names the replica it read.** `introspect()` is per-process by design (registry
  sizes, connection count, cron-running, RSS are all local to one worker), so on the SO_REUSEPORT
  cluster each reconnect can land on a different replica and the counts swing between refreshes -
  correct behavior that read as "is this broken?" on a showcase. The snapshot RPC now stamps
  `replica: leader.instanceId` (the same worker id `/demos/cluster-cron` shows), and the page
  renders "reading replica X" beside the refresh time plus a one-line note that the numbers are
  per-worker. `leader.instanceId` is the extensions leader-lease identity; it is null only before
  init / during build analysis, in which case the readout is hidden.

- **`ALLOWED_ORIGINS` (build-time) admits a deployment reachable under more than one hostname.**
  Comma-separated full origins, passed through to the adapter's origin policy; unset leaves it on
  `same-origin` pinned to the runtime `ORIGIN`. It is read when the bundle is built rather than when
  a container starts, because the origin policy is serialized into the build, so the compose file
  carries it as a build argument. New `test/e2e/ws-admission.spec.js` drives the handshake from a
  node client, which is the only way to set an `Origin` a browser will not let script touch, and
  asserts the accepted case alongside the refused ones - a suite that asserts only refusals passes
  equally well against a server that refuses everything, including one that is simply down.

### Changed

- Docker excludes dot-directories at the project root from the build context by default. The
  project files used by the build remain available.

- Each worker limits concurrent job admission checks to one per network and half its database pool
  (at least one). A busy worker now prompts you to try again instead of reporting an uncertain
  submission.

- Both Docker stages use Node 22.24.0 on Debian trixie and install dependencies without Git. CI runs
  on Ubuntu 24.04.

- The app runs on svelte-adapter-uws 0.6.0-next.99, svelte-adapter-uws-extensions 0.6.0-next.66 and
  svelte-realtime 0.6.0-next.93, with every other dependency at its current release. uWebSockets.js
  20.69.0 comes bundled with the adapter instead of as a direct dependency, and the icons come from
  `@lucide/svelte`, which replaces the deprecated `lucide-svelte`.

- Every replica arms strict wire-subscribe authorization at startup and does not boot when the
  adapter cannot confirm it. The privacy demo's reset windows take their generation from one Redis
  store shared by all replicas, so every replica re-keys its noise the same way. On shutdown, RPC
  and cron work already running gets up to five seconds to finish before the stores close.

- PostgreSQL migration `012_demo_jobs_pending_capacity.sql` (required by readiness and the deploy
  check) brings the jobs tables to the task runner's current schema: pending-task counts kept by
  statement triggers, the pending-age index, deferred claim settlement and the sampler lease table.
  It counts the jobs already pending when it runs, and workers of the previous release keep running
  jobs against it. The migration text guard accepts a plpgsql function pinned to `pg_catalog`.

- A job submitted while the task queue is full is refused with "The job queue is full. Try again in
  a few minutes."

- Forget me erases on the replica that serves it with realtime's worker-scoped call, which realtime
  requires on a cluster, and passes one erasure token issued by the shared aggregate generation
  store. A retry from the same connection reuses the token. When no token can be issued, the answer
  is FORGET_INCOMPLETE and nothing is erased.

- Dragged sticky notes move with a compositor transform. Boards with more than 100 notes render
  cards near the viewport and keep the active editor and drag mounted.

- Arena and shooter movement stop scheduling frames when controls are released. Arena population
  changes reach the HUD over a shared stream scoped to the current world. Multiplayer cursors follow
  the latest pointer position in each frame, and the typing indicator clears after two idle seconds.

- The online badge receives a count. The home page shares one board-count stream and one clock
  across all board cards. Only the push demos load the recipient list.

- Build the demo with SvelteKit 3 and Vite 8. Configure Kit through the Vite plugin and check the
  emitted browser hydration modules against the server build.

- Note drags reach public, Acme and Globex at full rate as transient frames, which are never
  replayed. Locked dirty flushes publish committed row fields with the latest local position, and
  pointer completion persists and publishes the final position under the same cross-replica lock.
  Dropping a note again while its previous drop is still saving saves the latest position, and note
  edit, focus, delete, undo and arrange writes run inside the board lock's transaction. Returning
  observers load a fresh snapshot.

- The public Compose deployment explicitly binds to IPv4. Revisit source prefix grouping before
  adding IPv6 ingress.

- Links to demo source open in a new tab so the live page stays open.

- Schema evolution labels live updates separately from loader and migrated rows, and its
  registration sample shows the string key.

- The cluster cron page explains how to observe the elected leader and keeps the tick counter and
  timestamp in separate columns.

- Gallery tiles describe their caret badges as compatible version ranges.

- Chat rooms show the message limit, idle expiry, and periodic cleanup in the message panel.

- Denied chat rooms show a high-contrast explanation and hide the live-room instructions.

- On phones, visitor names wrap and the default note color is available from a compact menu.

- Deterministic chaos compares the first 60 decisions even when a run lasts longer than the strip
  can show.

- Pagination keeps live appends in sequence when visitors load older rows, and sample severities
  match their log messages.

- Aggregate privacy labels the latest protected value accurately, and submission feedback keeps the
  contributor button in place.

- Budgeted RPCs, including stream subscribes, share 3,840 calls per network address every 10 seconds
  across replicas and tenants. Board storage and RPC refusals identify the shared address limit.

- The effect burst uses the selected product and quantity for all five orders, and the feeds display
  rows in source order.

- The offline guestbook keeps the composer in place, shows queued and posted counts, and preserves
  the composed time through replay.

- The reconnect demos label skipped counter ranges and count replayed events separately from live
  deliveries.

- Background tabs explain that live updates may be delayed and clear the message on return.

- Upload accepts multiple files through the labeled picker or drop area and explains how identical
  content shares a file record.

- The home sections share a width and intro text size, and the default note colors have a visible
  label.

- The board no longer draws your own cursor as a remote cursor. Multiplayer and collaborative editor
  rosters and peer counts leave out your own connection, and other tabs of the same saved visitor
  count as you.

- The notifications recipient list uses the same live visitor names as "Sending as", lists each
  visitor once across tabs, and drops a recipient whose last online lease expired.

- The notifications composer clears when a message is sent and restores the text if delivery fails
  before a new draft is typed. The sender sees the recipient's actual reply.

- Feature flag rollout cohorts are assigned only to confirmed saved visitors. A temporary session
  sees the old checkout, and its bucket reads "temporary session".

- The home page marks the shared example board and states its 24-hour note retention, the board
  activity ticker says "No recent edits" when nothing changed, and the server refuses blank notes.

- Board background swatches have names and a visible "Board background" label, and their rectangular
  shape sets them apart from the round note color swatches.

- The board's layout actions (tidy z-order, re-arrange by color, shuffle, group by author) ask for
  confirmation first, and shuffle places notes in separate cells so none hides another.

- The home page and the demo switcher use one catalog with the same names, groups and order, and
  long switcher entries wrap.

- Loading and pending labels end in three plain dots ("Loading stories...", "Requesting alarm..."),
  the outbound-webhooks retry ranges use a hyphen ("150-300 ms"), and empty job statistics show "-".

- New board notes open as a local draft: Save note or Ctrl+Enter saves, Cancel or Escape discards,
  and a blank draft is dropped. Escape cancels a note edit and Enter or F2 starts one, note author
  and controls sit in an always-visible footer, and tall notes scroll. Kanban card titles are
  buttons that open the rename field, new board URLs are built from the title, and the seeded board
  is called "Stress test board".

- The connection status reads "Live updates connected" or "Connection lost. Reload to reconnect.",
  and while connecting the navbar shows "Loading presence..." with a spinner on the connection icon.
  `/demos/from-seq`, `/demos/jobs` and `/demos/news` show loading states instead of zeros until
  their data arrives, and todos-rollback error toasts stay 6 s with `role="alert"`.

- The navbar and the demo pages use the identity confirmed by the live connection (name, colour,
  org, tenant and temporary flag) and show "Temporary visitor" until a temporary session's name is
  confirmed. `/demos/denials` and `/demos/tenants` disable switching for temporary sessions. They
  explain when to reload after a server refusal and when to check browser cookie settings. A lost
  session during a switch now shows recovery steps.

- On `/demos/forget`, Leave traces, Audit and the draft save send the displayed visitor id and are
  refused with `IDENTITY_CHANGED` when the connection belongs to someone else, and the erase prompt
  adds "This cannot be undone." The "What stays" table adds the shared control editor labels (Top-K
  and News keep the last editor's name for up to 10 minutes, a flag keeps it until the next edit or
  the scheduled reset) and the shared RPC network allowance, and states that stress-board notes can
  be cleaned up after 24 hours and that expired job allowance records go at the next committed
  admission check or cleanup.

- The scheduled demo reset restores the `/demos/news` rate and the `/demos/topk` speed and bias to
  their defaults. News, Top-K and Flags name who last changed a shared control ("Rate changed by
  X."), control changes reach visitors in tenant scopes, and the news, topk, flags, checkout, jobs
  and todos-rollback pages say their controls are shared by every visitor.

- `/demos/flash-sales` checks stock, decrements it, counts the sale and records it in one Redis
  script. Product cards keep the newest version when replicas broadcast out of order, and each sale
  carries the reset count, so a purchase broadcast after a reset does not reappear in Recent sales.
  Reset asks inline ("Reset sale" or "Cancel") and shows any error, "Spam N buys" is disabled while
  a reset is pending or running, the reset is disabled during a stress run, and sale ages read in
  hours and days.

- On `/demos/auctions`, Bid stays disabled until the connection, the push handler and your identity
  are confirmed ("Connecting to the auction..."). Bids after the deadline are not sent, the
  recipient list is capped at the bidder limit, and an auction with no bids ends with "No sale. No
  bids were received."

- On `/demos/lobbies`, joining by share code, from the Active list or by typing a number uses the
  same table code (a typed "07" becomes "7"). The list shows "Opening Table N..." and the panel
  "Joining table..." until the share code, roster and owner include you, switching tables leaves the
  previous one first, and the owner badge follows the live-connection identity.

- `/demos/alarms` shows "Requesting alarm...", "Cancelling alarm..." and "Checking for a pending
  alarm..." while a request is open, takes the deadline and clock offset from the server's reply,
  and labels times "Deadline" instead of "Fires at".

- `/demos/outbound-webhooks` states up to 3 attempts including the first POST, retry waits of
  150-300 ms and 300-600 ms plus jitter, and that a spent budget or an open circuit can end delivery
  early. A failing order shows "waiting for the delivery outcome (Ns)", and DLQ times are labelled
  sender clock and receipts receiver clock.

- `/demos/pressure` states the deployed cutoff (10,000 publishes/s per worker), says after a burst
  which replica answered and whether and why it shed background work, renames heap to "V8 arena
  used", and gives the sparkline a scale and a time axis that resets when the replica changes.

- `/demos/ops` labels its counters "active stream topics" and "stream subscriptions" and notes that
  connections include the dashboard's own socket and that handler counts cover loaded modules only.

- `/demos/jobs` "Fence mirror in Redis" reports whether the task runner has a fence ("checking",
  "enabled" or "not configured") instead of guessing from `REDIS_URL`.

- After you stop your own `/demos/chaos` run and the shared stream starts a new one, the decision
  strip follows the new run; your stopped run stays pinned above it.

- While the Redis limiter breaker is open, every budgeted RPC answers `SERVICE_UNAVAILABLE` "Request
  admission is temporarily unavailable." with a 30 s retry, and Redis connection errors and timeouts
  during a breaker probe get the same answer instead of a raw error.

- Socket hook failure warnings log at most 8 samples per hook and reason every 5 s, with a random
  connection id, an HMAC-hashed request id, the demo tenant, a reason category and a count of
  suppressed warnings. Extension frames without a string `type` are dropped with a warning.

- `scripts/scrape-metrics.sh` reads `METRICS_SCRAPE_TIMEOUT` (whole seconds from 1 to 60, default
  1); an empty or invalid value exits 2 before curl runs.

- Readiness requires migrations `009_job_receipt_admission.sql` and `010_board_source_capacity.sql`.
  Job admission limits concurrent checks per source before taking a database connection. Rolling
  back to the old receipt cleanup can allow a retry to create a second job after its original
  receipt is removed.

- Chat passive renewal follows the opening network. During the initial inventory invalid historic
  room names are unlinked, and appending may be refused while unattributed history could exceed 64
  KiB per visitor or over 200 custom rooms remain. The after-drain rebuild reports a temporary
  storage-check refusal while it runs. Until it has run, totals can stay overstated when an older
  image removed stored data without refunding its source charge.

- `svelte-adapter-uws`, `svelte-adapter-uws-extensions` and `svelte-realtime` are declared at exact
  versions (`0.6.0-next.99`, `0.6.0-next.66`, `0.6.0-next.93`). With caret ranges a fresh resolution
  could pick a later prerelease than the three that were tested together.

- The `/demos/topk` and `/demos/news` firehoses pause without leaderboard watchers and wake for
  visitors on any replica. Workers retry failed subscriptions to the shared watcher counts with a 1
  to 5 second backoff while they have watchers. While a worker still holds the cron lease, the
  watcher gate allows events if its subscription is unavailable or the Redis breaker is unhealthy.
  Losing the lease stops the cron. The leader trims news stories whether the view firehose is active
  or idle.

- The demo runs on `svelte-adapter-uws` 0.6.0-next.97, `svelte-adapter-uws-extensions` 0.6.0-next.65
  and `svelte-realtime` 0.6.0-next.92.

- The upgrade instructions require stopping older workers before durable alarm and Redis idempotency
  schema transitions.

- The topk rate check counts every lifetime event instead of the five rows shown, so its samples no
  longer depend on which items happen to rank in the top five.

- `/demos/from-seq` shows two reconnect ladders. The default stream resumes from its replay buffer
  and reloads through its loader once a pause outruns it; the fromSeq stream has no buffer and fills
  gaps from the durable store through `delta.fromSeq`, with the cron stamping its application
  sequence on the wire.

- Migration `006_demo_jobs_identity_receipts.sql` brings the durable task tables to the extension's
  current schema: the tenant identity stamp, per-tenant dispatch, enqueue receipts and idempotency
  owner tokens. Readiness now requires every checked-in migration, including this one.

- Host sampling reviews run on demand, and the README explains how to extract sysstat history and
  compare intervals.

- **`svelte-adapter-uws` moves to 0.6.0-next.94, and remote entities move between packets again.**
  The adapter's smooth-channel render loop read its motion flag one line after `beginFrame` had
  reset it, so playback frames never rendered and remote motion was quantized to the packet rate -
  on `/demos/arena` that is about 21 wire frames a second against a 60fps display, so the dots
  visibly stepped. Measured on the new version with the motion probe: remote motion on 100% of
  animation frames, 15.2 of 15.3 drawn dots moving per frame. The bump is adapter-only; the
  compatibility manifest qualifies it against the same `svelte-realtime` 0.6.0-next.90, extensions
  0.6.0-next.63 and uWS v20.69.0 the previous pin used, so nothing else moves.

- **Bumped `svelte-realtime` from `^0.6.0-next.85` to `^0.6.0-next.88`.** Room presence and
  enumerable counts now converge and release across replicas on a live-socket unsubscribe. The app's
  `unsubscribe` hook chains realtime's managed-topic drain before the extensions presence cleanup.

- **The `/demos` rail now appears at 1024px instead of 640px.** A fixed 13rem sidebar from 640px up
  meant every child page's `sm:` and `md:` breakpoint described a width the content column did not
  have, so responsive rules fired against a lie. Keeping the 640-1023px band rail-free makes those
  breakpoints honest; the switcher renders as a horizontal strip below 1024 and the active entry is
  scrolled into view within the nav's own scroll container (never the document). Child pages whose
  three-up rows fired exactly where the rail returns moved out to the next band. Sidebar titles were
  also reworded so the entry, not the primitive, leads.

- Update the WebSocket adapter to `0.6.0-next.95`, which skips subscription-total checks for
  incomplete connection snapshots and includes connection counts in mismatch diagnostics.

- Page, section and subsection headings use a shared 24/18/14px scale across the landing page, demos
  and board. Section titles wrap within narrow panels.

- **`/demos/effect` shows the causality it claims, on every viewport and to every reader.** Audit
  and notification rows now wear the order that caused them: the short order id and the buyer's dot
  travel into both downstream feeds (the wire always carried `orderId`; the page never showed it),
  so correlating the three columns no longer means reading timestamps, and the dot names its buyer
  via `title`/`aria-label` instead of being color-only. On short viewports the feeds sit below the
  fold and a publish looked like nothing happening; a successful publish now leaves a receipt naming
  what was placed, with a jump that scrolls the feeds into view. The three action buttons wrap as
  one group below the inputs instead of scattering between them, the qty field is `required` so an
  emptied field can no longer silently place a 1x order (the server clamps a missing qty to 1, and
  the old page leaned on it), the column subtitles and empty states rise to readable contrast (the
  closing aside was already lifted layout-wide), and the title names the API once: `live.effect`:
  one publish, three streams.

### Fixed

- Guestbook entries limit the displayed composition time to the hour before receipt. The chat index
  explains that Redis keeps a bounded message list.

- Connected visitors see who reset the checkout counter or cleared the shared jobs, todo list or
  collaborative document.

- Shared resets and personal erasure now ask for confirmation on the page even when the browser
  suppresses native prompts. Cancel or press Escape to leave the data unchanged.

- Flash sales record the purchase even when a legacy buyer name contains an unpaired surrogate.
  Redis protects stock across workers, and each worker queues its own buyers.

- Pressing Cancel in a note draft discards it even in browsers that move focus away before the
  click.

- The erasure page explains which step stopped after a change of identity and offers a reload.

- Each newsroom worker accepts up to 32 simultaneous webhook requests and two per network. Aborted
  and malformed bodies count toward the invalid request limit. A worker that sees the limit
  exhausted refuses that network for a minute before reading another body.

- The backup verifier compares restored and archived row counts in table-name order, including names
  such as `note` and `note_deletion`.

- Fresh Linux checkouts can run `./scripts/deploy.sh` and the reset and certificate commands
  directly.

- Successful deployments save the revision image and replica count in `.env` for subsequent Compose
  commands, or print the export command for custom environments. Failed scale changes roll back to
  the previous running count.

- The deployment guide explains how to recover from a failed rollout, including a manual rollback to
  a local revision image.

- `scripts/host/verify-backup.sh --create` captures and checks the standard Compose deployment.
  `--restore-empty` restores it to fresh volumes before the application starts.

- `bash scripts/compose-health.sh baseline` and `postflight` check maintenance readiness and
  recovery. Replicas without a healthcheck now produce an explicit refusal.

- The host access guide includes the firewall installation commands, timed rollback and policy
  removal.

- Auction requests expire on disconnect and use server time for bidding. Bidders see confirmation
  only after the server records their bid. Both sides can distinguish missing bids from an unmet
  reserve.

- Navigation labels, captions and secondary text use a solid theme colour in light and dark mode.
  Text on alerts and coloured buttons keeps the foreground of its own surface.

- The home page groups the boards and demo gallery in one main landmark. The shared canvas in
  Multiplayer has an accessible name.

- The home link announces Svelte Realtime Demo once, even on narrow screens that show only the
  family mark.

- Production builds no longer report server helpers as unwrapped live exports. The helpers stay
  server-only.

- `/demos/cluster-cron` assigns the tick number and stores the tick in one Redis script, so a
  dropped connection cannot leave a gap in the tick log's numbering.

- A dragged note position whose PostgreSQL commit fails stays unsaved with its recovery context and
  is written once the database recovers.

- The board's Arrange board actions open as a vertical stack above the button instead of a layout
  that overlapped it.

- Below 1024 px each demo switcher group keeps its full width, so wrapped links no longer overlap
  the next group.

- Demo pages wait for the connection to confirm a visitor's name before displaying it. The header
  and demo then show the same name, even without cookies. Identity confirmation retries on the same
  connection after a timeout, a temporary refusal or a rate limit.

- Scheduled notifications now retain a "fired" activity entry when the scheduler claims them.
  Delivery or timeout appears as a separate outcome. A lost Redis reply leaves the claim visible on
  reload and prevents a second dispatch. Live activity entries are added at the top in the order a
  reload shows.

- The navbar reports when online presence is unavailable and restores the count on the same
  connection after Redis admission recovers. Board readiness checks wait for the connected canvas
  independently of that count.

- Forgetting one visitor keeps unrelated sockets connected and counted even when their first gallery
  update spans more erasures than Redis remembers. Each erasure rotates the gallery generation once
  across all scopes. When the history runs out, the worker checks the pending visitor's session for
  revocation before retrying registration.

- The navbar, board cards and arena retry temporarily refused counts on the same connection after a
  cooldown. The arena shows the number of entities received and waits for the population before
  reporting a percentage.

- Shared events and final note positions stay in each tenant's replay history even when the last
  visitor disconnects. Live drag frames still skip idle tenants.

- Tidy, rearrange, shuffle and group now publish one update per moved or restacked note in bounded
  groups. Large layouts reach observers without exceeding the replay entry limit. Note creation
  shares the board lock with arrangements, and note changes publish only after the database commits.

- The cluster cron page refreshes its worker identity and lease after a reconnect, including when
  its first request lost the connection. The leader badge reports a pending or unknown reading until
  the worker answers.

- A visitor watching the privacy demo now sees a protected value released on another replica,
  including after reconnecting. An empty or erased aggregate still shows the held state.

- An optimistic todo now keeps a single row when its server confirmation arrives before the add RPC
  returns, including during a five-item add.

- Background work duration histograms retain their declared buckets when realtime and job workers
  share the metrics registry.

- Board streams validate the board ID before resolving the topic. This lets a worker with no
  local viewers recognize activity, settings and note updates and put them in each replay log.

- Board note drags now use `live.volatile` fire-and-forget calls and publish compact `{ note_id, x,
  y }` deltas on a dedicated volatile `noteMoves` stream with `{ seq: false }` across active scopes,
  avoiding Redis replay buffer churn and empty-tenant fanout. Live drag frames skip demo tenant
  scopes no replica is using (failing open when disconnected); sequenced events still reach every
  scope. Board arrangements emit one `arranged` position patch per scope instead of per-note
  updates; happy-path note edits, focus updates, drag completions, and deletions use board-scoped
  SQL predicates without redundant pre-SELECTs; the drag cache is indexed by board; and concurrent
  board joins coalesce through a single-flight short-TTL snapshot cache invalidated on committed
  local and peer changes, with positions not yet saved copied in from the drag cache. The Redis
  cursor tracker enables `minMove: 1`, viewport culling, per-subscriber backpressure drop
  (`256 KiB`), and `maxMovers: 1024`, and WebSocket `onUnhandled` switches directly on frame type
  without per-frame closures or cross-plugin dispatch.

- The board cursor overlay now rounds fractional-DPR canvas sizes, tracks viewport bounds through
  `ResizeObserver`, keeps pending animation frames across high-rate cursor flushes, viewport-culls
  off-screen cursors, and blits cached arrow-plus-label sprites. The board canvas caches its
  bounding rect and scroll offsets, rounds outgoing pointer coordinates to integers, skips unchanged
  moves, and reports its viewport for server-side culling.

- The flag controls keep pending edits visible until their own change is published.

- Saved notes can be dragged horizontally from their text on touch screens, and a cancelled gesture
  clears the drag state.

- Added a keyboard skip link for the demo navigation. Chat messages wrap on narrow screens, and the
  effect, lobby, and multiplayer demos respect reduced-motion preferences.

- Updated `ws` to 8.23.0, which bounds queued automatic pong responses.

- Todos, phases, flags, auctions, flash sales, effect feeds, job status and notification activity
  update across tenant scopes. Outbound webhook orders from every scope reach the shared delivery
  pipeline.

- Uploads, pressure ticks and shed events, organization audit logs, scheduled notifications, chat
  messages and newsroom stories update across tenant scopes. A tenant session's chaos ticker now
  publishes to that session's tenant-scoped topic, and mood submissions from tenant sessions feed
  the shared privacy round and aggregates.

- The README says the 100-call/10s RPC budget covers JSON calls only (the pinned `svelte-realtime`
  runs binary ingress targets outside the before-execute hook), that the anonymous RPC budget is
  shared across replicas through a Redis-held key, and that the field-performance minute and day
  budgets reserve no per-sender share. `/demos/forget` lists all six app-owned families and the
  60-second per-replica board and note creation cache, and `/demos/todos-rollback` describes toggle
  and remove as a JavaScript read plus a compare-and-swap Redis script.

- Chat shares a 16-room and 256 KiB message allowance per IPv4 address or IPv6 /64 across replicas.
  Cookie-backed visitors also have individual limits of eight rooms and 64 KiB. Visitors without a
  cookie share those smaller limits with their network. A refused send in an open room can be
  retried without reloading.

- Naturally expired chat room lists refund byte charges and release expired leases during inventory
  without interrupting chat. A membership heartbeat starts the next inventory once at least 30
  seconds have elapsed since the last complete pass. The deploy inventory rebuilds network totals
  from retained charges after older workers drain.

- Newly issued HTTP identity sessions expire after five minutes if the cookie never returns.
  Returning visits earn a sliding expiry of one hour, one day and then 30 days as the session ages.
  Open WebSockets renew that expiry during long visits. The unconfirmed pool holds up to 3,000
  sessions, with up to 120 unconfirmed and 1,000 retained per source. The private metrics endpoint
  reports unconfirmed sessions and issuance outcomes.

- The `/demos/forget` trace-log ledger now enforces a per-source visitor share (16 of the 256 fleet
  visitor slots, keyed by the shared source address digest attached to both cookie-backed and
  anonymous sockets) so one source minting fresh identities cannot exhaust trace storage for other
  visitors.

- `/demos/forget` tells visitors when their network's share of trace logs is full. Cookie-backed
  WebSocket upgrades make a second Redis round trip to read the key used to derive the source digest
  and refuse the upgrade if that lookup fails.

- New verified newsroom stories share a 120-per-minute fleet budget and a 12-per-minute allowance
  per address digest, and during a rolling update older and newer workers count against the same
  counters. Replays use neither allowance. Unsigned, forged, and expired requests have a separate
  allowance, and request bodies have a two-second deadline. Scheduled purges restore evicted seed
  stories.

- `npm run qualify` now removes any earlier report at `--report` as soon as command-line options are
  parsed (before scenario, manifest, and tarball validation can exit 2), rejects non-regular or
  unremovable report paths with exit 2, handles `SIGHUP` like `SIGTERM` (forwarding `SIGTERM` to the
  child process group for clean teardown), and checks repository dirtiness with `git
  --no-optional-locks status`. A flag followed by another option (`--report --scenario`) is refused
  as missing its value, and argument errors exit 2 before the report path is chosen and leave an
  existing report alone.

- The Forget me confirmation links the erasure decision to the retention disclosure. The disclosure
  lists the board activity feed and the network-address allowances that stay after erasure on
  connections without a session cookie. Erasure failures log the failing app family or framework
  scope with the visitor ID redacted.

- Anonymous connections share their source budget across replicas. New cookie issuance now has a
  per-source limit alongside the deployment limits, with separate metrics for each refusal. Existing
  sessions keep their own budgets.

- The gallery tells visitors when their identity is temporary. A newly issued identity expires after
  five minutes if the server never receives the cookie back.

- Auction listings and seller reservations share a Redis-clock deadline. Bid updates retain that
  deadline, failed or abandoned runs release capacity, and already-open auction feeds receive expiry
  notices.

- Field-performance collection reports the remaining time until the minute or daily budget resets in
  its HTTP 429 response.

- Document synchronization consumes the shared RPC budget. Live edits and mount cleanup remain
  available independently of that budget.

- A session-store outage preserves the existing HTTP cookie and refuses an ambiguous WebSocket
  upgrade. Identity erasure can only proceed after the session is resolved.

- Board storage limits apply across replicas. One network address can retain up to 16 boards, 512
  notes and 512 KiB, shared by cookie-backed and cookie-less connections. Cookie-less visitors also
  share a visitor allowance for their address. The protected demo board retires notes older than 24
  hours, and board, note and arrangement reads are bounded. Readiness requires
  `011_board_source_share.sql`.

- Duplicate todo IDs preserve the original item. Toggling retains legacy Unicode text, and cleanup
  reports how many rows remain when an older list exceeds the cap.

- Forget demo traces expire an hour after the first write. Per-visitor and shared storage limits cap
  retained rows and JSON bytes across replicas, and the metrics endpoint reports usage, refusals and
  erasure time.

- Audit writes require a recognized organization string before touching storage or publishing.
  Purges include every organization in the registry.

- Forget me clears cached chat, checkout, guestbook and coupon results in every tenant scope, along
  with the coupon holder record and auction seller index. It clears the visitor's RPC rate-limit
  buckets only for connections with a session cookie.

- Newsroom webhook requests share a bounded admission budget. Story snapshots, retention cleanup,
  and lifetime trending counts stay bounded during bursts and after purges. Protected metrics report
  webhook responses, retained rows, groups, and cleanup progress.

- Pagination cursors keep their place when older visitor rows leave the feed. A restarted worker
  preserves the shared history, appends drain oversized legacy logs in bounded 25-row batches, and a
  single scheduled purge clears all retained visitor rows (preserving seed rows and capping deletion
  replies/publications to the 200-row visible window for legacy overflows).

- Metrics and field-performance exports send `Cache-Control: private, no-store` to protect
  token-authorized responses from shared caches.

- The Kanban board shows a card once when concurrent moves leave overlapping order entries. Moving
  or deleting that card clears its old positions, and incomplete records stay hidden until they have
  a title.

- The pressure dashboard marks readings unavailable or shows the time of the last successful sample
  when an operating-system or adapter measurement fails. Live readings resume on recovery.

- `/demos/news` trending panels set each subtitle under its title on phones and in the three-column
  grid, and beside it only where a panel spans the full row on a tablet. All three panels take the
  same shape in every system font.

- `/demos/privacy` opens with the mood picker directly under the title, with the intro and the
  "Submitting as" line after it. The first mood button is on the first screen of small and landscape
  phones in wide system fonts too.

- `/demos/schema-evolution` shows the "Watching as" line and server version under the two panels,
  and on phones each panel lists its rows before its description. A live counter is on the first
  screen of a small phone in wide system fonts too.

- `/demos/cluster-cron` tick rows set the instance badge on a second line on phones, and the
  sequence column widens with the number. A row no longer runs past its column in wide system fonts
  or once the sequence reaches eight digits.

- Visitors whose session carries a tenant get `/demos/from-seq`'s live ticks, replay fill and
  fromSeq gap fill. The cron publishes each tick unscoped and into every tenant's scope, from one
  shared list of the demo's tenants.

- Public boards share board listings, settings, notes, and activity across the tenant picker.
  Visitors on the same board receive each other's changes, including arrangements. `/demos/tenants`
  and its gallery entry are titled "Multi-tenancy: isolated scratchpads" and say gallery boards stay
  shared.

- The checkout counter, replayed counter, offline guestbook, pagination log, schema-evolution
  counters, and cluster cron update live in every tenant scope.

- Managed board roles share one roster and cursor topic per public board while releasing observers
  and participants independently. Read-only roster access holds an explicit grant, and participation
  retains background pressure admission.

- Alarm schedules, fired records and retention use separate Redis keys for each tenant and the
  public scope.

- Board presence and cursor clients wait for managed participation and use the server-resolved
  topic, preserving tenant scope across route changes and reconnects.

- Delayed shooter actions retain their click-time server-clock estimate. The latency slider reaches
  2000ms, marks the 400ms ceiling, and explains the server's measured rewind allowance. Leaving the
  page cancels pending shots.

- Shooter score panels show the server-measured rewind used for the last hit. The last-hit rewind
  reads "current position (history unavailable)" when the server used the target's current position,
  "<1ms" below a millisecond, and "unavailable" without a value.

- Pagination captions show the retained server cursor as JSON instead of only its shape.

- Erasure resets mood aggregates and preserves synthetic leaderboard counts through explicit
  aggregate policies.

- Uploads use the public cancellation signal and release their active slot on cancellation.

- Durable jobs retain their W3C trace context in the versioned database schema with automatic schema
  changes disabled.

- Alarm reconciliation awaits durable scheduling and cancellation; rejected replacement writes fail
  the callback while preserving the pending intent.

- Shooter input validates finite bounded movement and shot angles while keeping health and score
  changes server-authorized.

- Notification failures use fixed public messages and bounded outcome metrics, keeping backend
  exception text out of replies and shared activity.

- The monitoring scraper verifies the HTTPS peer before sending its token and reports failed scrapes
  without exposing credentials. Private trust roots can be supplied through `METRICS_CA_BUNDLE`.

- Order products and feature flags accept only their own catalog keys, rejecting inherited object
  members before any state is written.

- Development checks include explicit Node 22 type declarations, and the dependency lock uses
  patched Vite, Undici, devalue and source-map-js releases.

- Anonymous HTTP visits share atomic session-issuance and retained-session limits across replicas.
  Capacity refusal and storage failures issue no bearer cookie.

- Cookie-less WebSocket reconnects share an anonymous abuse budget instead of receiving a fresh RPC
  allowance with each ephemeral identity.

- Deployable builds allow 100 WebSocket upgrades per source every 10 seconds per worker and cap each
  worker at 2,000 connections. A source can hold 80 live sockets per worker across cookie-backed and
  cookie-less visitors. The app records source-share refusals in `/metrics`. The admission tier
  verifies the shipped limits and connection cleanup on two local workers.

- Reset, certificate and backup operations select the same explicit Compose file as deployment,
  including recovery checks and the maintenance runbook.

- Migration discovery rejects misnamed SQL files and standalone `public` or `search_path` tokens;
  the integration procedure documents its isolated-schema requirement.

- Board deletion errors retain their undo context, and a persistent live region announces deletion
  and restoration without repeating countdown updates.

- Repeated board undo announcements clear across a rendering interval before restoring the same
  message.

- Deployment build, migration, rollout and health checks explicitly select the checked Compose
  configuration, preserving the separate rollback merge.

- Build-context checks reject unsupported YAML line separators in Compose files before reading
  comments or build declarations.

- Host sampling uses available logs and counters without assuming a configured monitoring service.

- **The control-colour vocabulary is written down where colours get chosen.** `btn-warning` is the
  dress for a control that induces chaos or failure on purpose - a retry storm, a shed simulation, a
  deliberately failing order - and nine of the eleven that wear it are exactly that, so the yellow
  reads as a promise that pressing this makes something go wrong deliberately. It is not the dress
  for a destructive action; those wear `btn-outline btn-error` and go through the confirm step. Two
  controls used it for something else and have been brought into line, because a vocabulary that
  holds except twice predicts nothing: the board's "Shuffle notes" FAB is now neutral, which still
  tells it apart from its siblings without borrowing the chaos reading, and the notification inbox's
  "Dismiss" is now ghost so the success-dressed "Got it" carries the pair on its own. Neither
  induces failure. The FAB menu test that located Shuffle by `.btn-warning` now locates every action
  by the label a visitor reads, so it pins the menu's contents instead of its dress - asserting the
  colour meant a renamed action passed while a re-dressed one failed.

- **A bare checkbox had no target but itself, and the floor never reached it.** The coarse-pointer
  policy puts the 44px floor on the label that wraps a checkbox or toggle, which leaves the drawn
  control exactly as designed - but a control with no label wrapping it has nothing else to hit, so
  the todo list's per-row checkbox stayed 24px on a phone while the policy claimed otherwise. It now
  has a label of its own, wrapping only the control, so the floor lands on a real target and the
  drawn box keeps its designed size; the label rule gained a width floor too, since a label wrapping
  nothing but a control has no text to make it wide, and a 44px-tall target 24px wide is not a 44px
  target. A label wrapping only a control also centres it now, because a floor applied to a
  left-aligned flex label put the whole extra 20px on one side: taps left of the control missed
  while the same distance to its right landed, and nothing on screen said which. Labels that also
  carry text keep their own layout. A pseudo-element overlay is not inert: a 60px `::after` on a
  20px checkbox is generated and returns that same input from `elementFromPoint` 40px out,
  positioned or static alike. The label is chosen on its merits instead - it carries meaning as well
  as area, activating the control and reaching assistive technology where a decorative overlay does
  neither, and it cannot quietly cover the control beside it. The test checks four things: the
  target's own box must meet 44 in both axes, every corner of the 44px square centred on the drawn
  control must hit-test back to that control, the control must not carry the floor itself in its
  computed `min-width`/`min-height`, and its drawn box must stay at its designed size rather than
  merely under the ceiling. The app-wide sweep now pins the drawn box as policy rather than as one
  example, and at the exact number rather than under a ceiling - a ceiling admits every redesign
  smaller than itself, and one daisyUI size step up (checkbox-md to checkbox-lg, 24px to 28px) is a
  visibly different control that clears a 28px ceiling exactly. Two facts are pinned because they
  fail for different edits: every server-rendered checkbox and toggle must draw at the exact size
  daisyUI designs its declared variant at, which catches a stylesheet rule growing the box, and
  every route must render exactly the selector variants the sweep states, which catches a markup
  swap to a larger variant - the swapped control draws correctly for its new class, so only the
  census names it. The census doubles as the sweep's proof it measured anything: if the selector
  drifts or the pages stop rendering, the listed routes come up empty and the comparison fails
  rather than the sweep vouching for controls it never saw. The per-todo checkbox is pinned the same
  way, at its designed 24px exactly instead of under a ceiling. daisyUI 5.5.19 draws all three
  selector controls WITH `:before` - the checkbox's checkmark, the radio's dot, the toggle's knob -
  so only `::after` is free, and the diagnostics probe now pins both halves against the app's own
  compiled stylesheet so the comment cannot drift from the dependency.

- **The name sweep could not reach two of the five controls it claimed to enforce.** A directory
  scan finds `/demos/chat`, never `/demos/chat/<roomId>`, so the chat composer sat outside the sweep
  while the sweep looked complete; deep paths reachable by URL are now listed explicitly and the
  sweep asserts they actually contributed controls, so a route that silently stopped rendering
  cannot pass as covered. The lobbies composer exists only after a lobby is joined and no URL
  reaches it, so the policy is enforced in the spec that performs the join.

- **The rollback demo's mechanism note said the opposite of what the server does.** The note told
  visitors the handler throws `LiveError('FORCED', ...)` *immediately*, which stopped being true
  when a deliberate 400ms wait was added so the optimistic row is on screen long enough to see roll
  back. The page was teaching one thing while doing another, and the pause read as latency rather
  than a choice. It now states the wait, and why it exists: the failure is already artificial, so
  delaying it costs nothing real and is the only thing that makes the arc observable. A test pins
  the note against the behaviour - it must name the delay and must not claim an immediate throw - so
  the copy cannot drift back to contradicting the code. The number is now stated once: the handler,
  the note a visitor reads, and the regression all import `FORCED_FAIL_DELAY_MS` from one shared
  module. Three independent literals agreed until one of them moved, and nothing failed when they
  stopped agreeing - which is the same defect the note was written to prevent, sitting in the test
  that was supposed to catch it. Drift now fails; changing the constant moves all three together and
  passes, which is the point.

- **Two visitors on /demos/schema-evolution no longer settle on different numbers.** The counter
  publishes an absolute value from whichever replica served the click, and `merge: 'crud'` replaces
  by key as frames land - so two clicks on different replicas reached two clients in opposite
  orders, and the client that received the higher value first displayed the lower one *permanently*,
  because those two publishes were all there would ever be. The divergence was terminal, not a
  transient reorder. Both panels now display the newest observation of each counter instead of the
  last frame to arrive, ordered by `modifiedAt`, which is stamped inside the Redis script that
  performs the write - so every replica reads one clock regardless of which instance served the
  click. The envelope's `seq` cannot do this: it numbers per-subscriber delivery, so the same
  logical event carries a different number on each client. A same-millisecond tie is broken by the
  higher count, since a counter that only rises makes the larger value the later one, and a reset is
  ordered by the same rule rather than special-cased. The rule lives in `$lib/newest-wins` with unit
  coverage that replays the captured wire order on two independent clients and asserts they
  converge; removing the ordering comparison fails four of its five tests.

- **The narrow switcher's fade is now observed, not just its state machine.** The regression
  asserted the `data-overflow` attribute through all four transitions, which is the state that
  DRIVES the affordance rather than the affordance itself - every mask rule could be deleted and the
  test stayed green. Each state now resolves the computed mask to the EDGES it fades and asserts the
  exact set: the right edge alone at the start, both in the middle, the left alone at the end, and
  none at all at desktop width where the strip does not scroll. Asserting only that a gradient
  exists, or only that the states differ from one another, is satisfied by a fade painted on the
  wrong edge - which tells a phone visitor the opposite of the truth about where the catalog
  continues. Disabling the mask rules fails it, and so does swapping the two of them.

- **A single error toast on /demos/todos-rollback never expired.** The removal timer compared object
  identity against the entry it had closed over, but `toasts` is `$state`, so the array holds a
  *proxy* of that object - the comparison matched nothing, the filter removed nothing, and the alert
  sat over the list it was reporting on until a reload. It hid because the coalescing path removes
  correctly by accident: its entry comes out of `toasts.find(...)` and is already the proxy, so only
  a lone error - one failure, never repeated - was stranded, and the burst case that the suite
  exercised always cleaned up. Removal now keys on the entry id. The spec asserted the toast appears
  and never that it leaves, which is why an indefinitely mounted alert passed; it now asserts both,
  and restoring the identity comparison fails it. It also holds the toast to its DECLARED lifetime
  rather than to a round number: ten seconds against a declared 3.5 accepts an alert outliving its
  contract threefold, and since the toast sits over the list it is reporting on, that lifetime is
  how long the demo obscures its own subject. The number is now one exported constant the component
  and the regression both read.

- **A top-K bar assertion sat exactly on its own rounding boundary.** `progress` is parsed out of
  `style.width`, which the browser serialises rounded to four decimals, and the assertion allowed a
  tolerance of 0.00005 - precisely the largest error that rounding can produce. Any share landing on
  the half-ulp failed: a tier lost this test to 19.53125 arriving as 19.5312. It now allows three
  decimals, which clears the representation by an order of magnitude and stays far tighter than any
  real mismatch, since computing the bar against the leader rather than the total moves it by whole
  percent.

- **No control uses its placeholder as its only name.** Five controls had no accessible name at all
  - the demo filter on the landing page, the chat and lobby composers, the kanban add-card field,
  and the collab-editor textarea - leaving a placeholder as the only description of what they were
  for. That is not a stylistic point: a placeholder vanishes the moment the field has content, so
  the description disappears exactly when a visitor reviews what they typed; it is drawn in a muted
  colour that fails contrast by design; and it is not a dependable accessible name. Each now carries
  one, scoped where a page has several of the same control (`Add a card to {col.label}`, `Shared
  document, {mode} selections`). They are `aria-label`s rather than visible labels on purpose: these
  are compose fields sitting beside their own send button and under their own heading, where a
  visible label duplicates what is already on screen - the defect was the missing *name*, not
  missing visible text. New `test/e2e/accessible-names.spec.js` sweeps every route and fails naming
  any control whose only description is its placeholder, using the DOM's own `labels` association so
  a `for=` reference and a wrapping label are both honoured without re-implementing either rule. The
  other eleven placeholder-bearing controls already had names and were left alone.

- **A coarse-pointer control floor, stated once instead of per control.** Over a hundred controls
  sat below the 44px touch floor - 82 `btn-sm` and 21 `btn-xs` in source, and daisyUI's *default*
  `.btn` and `.input` land on 40px too, so the shortfall was wider than the compact variants. The
  alternative was a `pointer-coarse:min-h-11` utility on each one, which costs a class on every
  control on every page, is invisible when it is missing, and silently fails to cover the next
  control anyone adds. One `@media (pointer: coarse)` block in `src/app.css` now sets the floor for
  `.btn`, `.input`, `.select`, `.file-input`, `.textarea` and `.tab`, plus a width floor for square
  icon buttons. It is unlayered on purpose: daisyUI's component rules sit in a cascade layer and
  unlayered styles beat layered ones whatever their specificity, so it needs no `!important` and no
  selector escalation. Nothing is added to the markup and no JavaScript runs. The selector controls
  are covered too, by the target a finger actually has to hit rather than by the drawn box: a
  `.range` is operated by dragging its own track, so nothing around it can stand in for it and the
  control carries the floor itself, while a `.checkbox` or `.toggle` is also operated by its label,
  so the floor goes on the label and the drawn control is left exactly as designed. Only a direct
  child counts, since a label wrapping a row of controls is not the target for any one of them. New
  `test/e2e/touch-targets.spec.js` sweeps every route for controls under the floor and names each
  one with its page, size and classes; it discovers routes from the filesystem so a new demo is
  covered the moment it exists, and it asserts it actually measured controls, because a sweep that
  finds nothing would otherwise report success.

- **The checkout retry lockout is latched, not sampled.** The assertion that `Place Order` disables
  during a retry storm was racy by construction rather than by bad luck: an in-page
  `MutationObserver` timed that window at 7-10ms (p50 9ms) across ten runs, and `toBeDisabled()`
  cannot evaluate until the click has round-tripped out of the browser - so under full-tier load the
  window closes before the first poll and every later one sees the settled state, which is a test
  that can only fail. An observer installed before the click now latches the transition, which
  cannot miss it however short it is, and the wait settles on the storm finishing so the latch is
  read after the window rather than before it opened.

- **`/demos/upload` describes `live.notify` accurately.** The page and module claimed the upload
  notification fanned out to "every other tab the same user has open". `live.notify({ userId },
  ...)` targets the user's most recently connected socket, locally and through the cluster registry
  - last-write-wins, not fan-out. Copy, headings, and the closing explainer now say that.
  Re-uploading a file is also an upsert rather than a second logical entry, since ids are
  content-addressed: the record, its order-list position, and the byte counter move together in one
  Redis turn.

- The host firewall unit starts before network configuration, systemd units are checked out with LF
  line endings, and maintenance checks verify both address families. Installing the script and unit
  on the host needs operator approval, and the `cmp` checks pass only after that install.

- WebSocket-first connections use ephemeral identities instead of leaving unreachable 30-day
  sessions in Redis.

- Maintenance readiness capture handles terminal Ctrl+C and preserves error-based outage windows and
  completed outcomes.

- Startup diagnostics retain early arena loading failures and name failed entry modules before
  delivered siblings.

- JavaScript syntax checks skip retained local worktrees while continuing to validate nested
  application source directories.

- Board undo errors clear after six seconds; countdown updates stop at expiry and stay outside the
  live announcement region.

- Note deletion and undo acquire the board lock before child rows, preventing deadlocks with
  stale-board cleanup.

- Board names wrap without clipping, with a keyboard-accessible rename control. The canvas fits
  below the header and above the activity bar, and section headings preserve whole words beside
  supporting text.

- Maintenance readiness capture continues through postflight failures until the external smoke and
  readiness checks recover; the runbook checks dependency health, unchanged images and that no
  service has failed.

- Wire diagnostics follow the current document across navigation, retain unanswered requests across
  reconnects, and exclude delayed frames from replaced documents. History changes cannot rotate the
  observation while the matching document response is still pending.

- Docker build-context checks reject Dockerfile-specific ignore files for every repository-root
  build declared in the deployment and rollback Compose files, including parent-relative and
  absolute context aliases. Unsupported multiline context and Dockerfile values fail explicitly.

- News and Top-K controls retain the latest Redis write when replica publishes arrive out of order
  and recover after Redis revision counters reset. Each subscribed page reconciles every notified
  control with serialized snapshot reads, including initial load and reconnect; notifications
  arriving during a read trigger another read. A client-side return within the ten-minute stream
  resume window reads each control twice, for the retained value and then the resumed snapshot.

- The touch sweep checks the width of checkbox and toggle labels as well as their height, removes
  its temporary todo even when an assertion fails, and only empties the shared kanban fixture inside
  the isolated local test harness. Remote runs explicitly report omitted seed-button coverage.

- A wire report with one received frame lists its value without claiming it repeated an unchanged
  payload.

- **Re-arrange by color and Group by author work on large boards.** Both cascaded each group down a
  single column, so a group of 286 or more notes put its last note past the bottom of the board (y
  10000, which the note table enforces), and Group by author ran past the right edge once a board
  had 40 or more authors. The arrangement is written in one statement, so one note out of bounds
  failed all of it and nothing moved. A group now continues in the next column after 20 notes, a
  column that would cross the right edge starts a new row below, and every position is clamped to
  the board. The in-memory dev store refuses the coordinates Postgres refuses, so dev no longer
  hides this, and a failed arrangement now shows an error on the board instead of only an unhandled
  rejection in the console.

- **`/demos/alarms`: one schedule is logged once, and a schedule the server confirmed survives an
  alarm firing at the same moment.** A visitor who opened the page while an alarm was firing read
  the pending schedule before the fire had cleared it and armed it again, so the room fired twice
  and logged two records for one schedule. A schedule made in that same moment was deleted by the
  fire, which cleared the pending key whatever it held, after the visitor had already been answered
  with its fire time; the next page load then cancelled the alarm. A fire is now recorded by one
  Redis script that appends the record and clears the pending schedule only when that schedule is
  the one the fire was armed for. Any other fire - the second fire of one schedule, or one whose
  schedule was replaced or cancelled while it ran - writes nothing and arms whatever schedule is
  still pending. `test/e2e/alarm-log.redis.spec.js` runs the script against the harness Redis and
  replays both orderings.

- **`/demos/alarms`: fired alarms that age out now leave every open tab, not only the one that
  loaded.** When the log's loader prunes records older than 24 hours it announces each removal so
  already-open tabs drop it. It called the loader ctx's `publish` as `publish(event, data)`, but a
  stream loader's `ctx.publish` takes the topic first (only `onAlarm`'s ctx is scoped to its room),
  so each removal went to a topic named `deleted` that nothing subscribes to, and open tabs kept
  showing records Redis no longer held until the next schedule or cancel refreshed them. The
  removals now name the log stream's topic, and the loader refuses to run without one, so a call
  that leaves it out breaks the room from the first load (no alarm is armed and the log stays empty)
  instead of failing only the loader runs that prune an aged record.

- **`/demos/arena` stops reporting that it receives more entities than exist.** The interest HUD
  reads "receiving X of Y", and the two halves come from different clocks: X is the live interest
  set, Y a population poll that refreshes every two seconds. While the world grows, a client whose
  interest set has already taken the new entities in is measured against a population that has not
  counted them yet, and the HUD prints a fraction above one - "receiving 150 of 149" - which no
  consistent pair can produce. The percentage beside it was clamped at zero, so the impossible pair
  sat on screen next to a plausible-looking number, which is the worse of the two failures: a reader
  checks the part they can verify. The denominator now takes the live count as a floor, which is
  evidence rather than a clamp - an interest set holding N remote entities is proof the world
  carries at least N besides this client, so a smaller polled figure is known to be out of date. An
  agreeing pair is untouched and still reports the real cull. The derivation moved into
  `src/lib/interest-reading.js` so the impossible pair can be fed to it directly, because the race
  that produces it in a browser arrives at most once per poll interval and only while the world is
  growing.

- **The shared board no longer offers an undo that only repainted the presser's screen.** Ctrl+Z,
  the redo chords, and the header's Undo/Redo buttons were wired to the stream's history API, which
  restores a local snapshot and nothing else: no call is issued, nothing is published, and the note
  a visitor watched return stayed deleted for every other visitor and on the next reload. On a
  shared canvas that is a silent, confidently wrong answer - a visitor deletes, undoes, sees the
  note return, and leaves believing the board is intact. The wiring, the buttons, and the chord
  handler are removed, so the pressing screen now shows the same truth as every other one, and the
  drag handler stops pausing and resuming a history nothing records. The tests that covered the
  chords asserted the repaint - note count 1 -> 0 -> 1 in the pressing tab - so they passed with the
  defect fully present; the spec now asserts from the other side: after a delete, the chords restore
  nothing even locally, the deletion survives a reload, a FAB shuffle stays shuffled on the pressing
  screen and after a reload, and the header carries no undo controls - so rewiring the history API
  to these gestures brings the repaint back and fails the spec on the spot. A real collaborative
  undo is a compensating publish scoped to the visitor's own action, inside a stated window - the
  kanban delete toast is the shape - which is why a local snapshot restore was never a smaller
  version of it.

- **A build can no longer ship a client that reads another evaluation's hydration payload.**
  SvelteKit compiles the client's payload access to a global named by a hash of `version.name`, and
  the default `version.name` is the timestamp at config evaluation - so a config evaluated more than
  once inside a single build can render HTML defining one global while the client bundle reads
  another, and every page then dies at hydration on the first property read (`reading 'data'`)
  before constructing a socket. The failure presents as an entire run of pages dying this way while
  an unchanged rebuild is healthy - the signature of a race, and one a count-based test suite reads
  as a total regression rather than as a broken artifact. The build script now pins the version once
  per invocation through the environment and the config reads it, so every evaluation agrees by
  construction whatever triggers the re-evaluation; version semantics are unchanged (one fresh
  version per build invocation, same version.json behaviour). Pinned by a unit test that evaluates
  the config twice with cache-busting imports under one pinned environment and asserts both
  evaluations agree - removing the pin from the config fails exactly that test.

- **A build whose server and client halves disagree on the version hash now fails instead of
  shipping.** The version pin keeps every evaluation of the config inside one build on one version,
  but the server half still reads its hash from kit's generated server file on disk, and other
  processes in the same checkout rewrite that file with a version of their own, outside the build
  lock: a `svelte-kit sync` run directly, every time it runs, a `vite build` started directly as it
  starts and again as it analyses and prerenders, and a vite dev server when it starts or restarts,
  when `app.html` changes, or when the server hooks or service worker file appears or disappears. A
  build whose server half read such a write rendered every page and hydrated none of them, and vite
  reported success. `scripts/build.mjs` now reads the hash the built server defines its hydration
  payload under and the hash the client reads, and fails the build naming both when they differ,
  skipping the two other globals kit names under the same prefix (`__sveltekit_dev`,
  `__sveltekit_sw`). A half in which no hash is found fails the build too, so a kit release that
  spells them differently stops builds rather than silently turning the check off. The output
  directory the adapter writes and the check reads now comes from one function, `buildOutDir()` in
  `scripts/build-output.mjs`.

- **`npm run check` works in a checkout whose path holds a space, a non-ASCII letter, `%` or `#`.**
  The syntax and cron-registration checks took the repository root from a file URL's pathname, which
  stays percent-encoded, so under a path such as `C:\Users\Jane Doe\` they failed with `ENOENT`
  before checking anything. They now convert the URL with `fileURLToPath`.

- **`npm run check` waits for a build in progress instead of breaking it.** Its first step,
  `svelte-kit sync`, rewrites kit's generated server file with a version of its own, so a check
  started while a build ran could leave that build's two halves on different version hashes and fail
  it. `npm run check` and npm's `prepare` step now run the sync through `scripts/sync.mjs`, under
  the lock `scripts/build.mjs` takes: a check started during a build prints `build lock: waiting for
  the build held by pid ...` and syncs once the build has finished, and a build started during a
  sync waits the second or two the sync takes.

- **Listing an auction answers when the lot is listed, not when the auction ends - which the
  slider's own maximum could never reach.** `createAuction` awaited every bidder's push reply before
  returning, and collecting those needs the full listed duration plus the reply grace: at the
  duration slider's maximum that is longer than the RPC's own timeout, so the one value the control
  offers as its ceiling failed deterministically, the value below it failed too, and the band under
  that was a latency coin flip - the demo's own UI guaranteed the error it reported. It was never
  the rate limiter, which rejects fast rather than holding a call open. The RPC now returns `{
  status: 'listed' }` the moment the lot is published to the active stream, and the bidding runs
  detached: same fan-out, same per-bid publishes, same minimum-duration hold, same settlement -
  `ctx.publish` is platform-scoped, so nothing in the run ever depended on the RPC staying open. The
  outcome reaches the seller the way it already reached everyone else, by the lot leaving the active
  stream and landing on the recent stream; the seller's result banner arms on 'listed' and settles
  from that record, and the form is usable again immediately - listing stopped being a thirty-second
  lease on the page. The empty room keeps its synchronous answer: `no-bidders` has no run to wait
  for. A run that crashes between bids cleans its lot out of the active stream and logs, rather than
  fabricating a result or leaving the lot live forever. A test lists a lot at the maximum duration
  and requires 'listed' within seconds, with the form re-armed, the countdown live and the bidder's
  card up.

- **The cluster-cron instance list says what it is derived from, so a healthy deploy stops reading
  as dead replicas.** The panel was headed as a plain roster, but the list is derived from tick
  authors plus the replica serving your page - and only the leader ever writes a tick, which is the
  demo's entire point. On a four-replica deploy the panel therefore correctly showed two rows, and
  to exactly the audience this demo exists for - people evaluating whether the clustering works -
  that read as two dead replicas. The heading now states the derivation, the third-state badge says
  past leader instead of follower (an id enters this list only by having authored ticks; it may not
  even be alive, and follower implied a live roster member), and a caption states outright that
  replicas which correctly stay silent never appear here. No behaviour changed; the honesty is
  entirely in the label, the badge, and the caption, and the test pins the derivation heading and
  the caption's two load-bearing phrases so neither can quietly revert to roster language.

- **A reset made in another browser clears your claimed-coupon badge, not only the pool.** Two
  browsers each claim; one resets the demo. The other received the pool going back to full and kept
  its own green Claimed badge beside it - the shared value updated while the per-visitor flag lied,
  because a claim and a reset both arrive as the same event carrying a pool number, and the page had
  no way to tell them apart. The reset's publish now carries the one bit the number cannot: a marker
  that rides the event only, never the stream's loader value, so a fresh subscriber cannot mistake
  the resting pool for a reset that concerns it and an ordinary claim elsewhere never clears
  anyone's badge. The page clears its claim state on the marker - badge gone, button back to its
  unclaimed label - and the pinned test proves the cleared state is real rather than cosmetic by
  claiming again from the browser that did not reset. Dropping the marker from the reset's publish
  fails exactly that test.

- **The latency slider lags your shots, not your keys.** Movement commands were wrapped in the same
  invented `setTimeout` as shots, and the command call is where the local prediction runs - so at
  the slider's top the player's own dot trailed every keypress by 600ms, which reads as broken
  controls rather than as simulated latency. Prediction exists precisely so movement stays
  responsive at any real or invented latency; only the authority should see you late. Movement now
  sends immediately and stays predicted, shots keep their delay - the slider's actual subject, since
  the fairness story it demonstrates (the rewind measured from when the send leaves, aim ageing
  while a shot waits) is entirely about shots - and the copy says so. Pinned with an in-page
  stopwatch so runner latency cannot eat the margin: at the slider maximum, the first movement after
  a keydown must arrive within 500ms; restoring the wrapped command fails it at the full slider
  delay, measured in the failure message.

- **Fired alarms leave the log after a day instead of surviving indefinitely.** The fired list was
  bounded by count alone - twenty entries, newest first - so with light traffic nothing ever aged
  out and records from days past sat in "Fired alarms" reading as staleness in a realtime demo. The
  purge module even excluded this demo from cleanup on the grounds that its state lives in TTL'd
  Redis keys, and no key in the module carried a TTL: the exclusion was justified by a mechanism
  that did not exist. Retention is now both the count and an age. The loader prunes records older
  than 24 hours on every run - removed by value rather than by index, so an alarm firing between the
  read and the trim cannot have a live record cut off in its place - and publishes a deletion per
  pruned record so already-subscribed tabs converge. Both keys now carry real TTLs, which is the
  abandoned-demo half: every fire refreshes the log's TTL, so the key only drains when nobody fires
  or reads for a day, and the pending-intent key expires far beyond its fire time so an expiry can
  never read as a cancellation of a live alarm. The age boundary lives in a pure module with unit
  coverage from both sides of the exact edge - a record one millisecond inside the window survives,
  one exactly at it goes, and a record with no readable timestamp goes too rather than living
  forever on the strength of a field it does not have. Flipping the boundary to include-the-edge
  fails exactly the boundary test.

- **The bid amount you type into a live lot is visible in the dark theme.** The input sits inside a
  coloured alert card, and the alert sets a text colour for ITS background while the input keeps its
  own field surface - in the dark theme those two nearly coincide, and the typed amount rendered at
  1.13:1 against its own field: the value bound (the button beside it updated), the number was
  simply invisible. The field's text is now dressed for the field's surface. Pinned by measurement
  rather than by class name, in both themes: the test types into the input on a live lot and asserts
  the computed colour against the computed background the glyphs actually paint over clears WCAG AA,
  so a re-dress that stays invisible fails with the rendered colours and the ratio in the message.
  The ruler is fixed beside it: the shared contrast helper read only `rgb()` computed values, and
  the theme palette serializes as `oklch()` - whose channels, read as rgb bytes, produce a
  confidently wrong ratio. The helper now converts oklch through the OKLab matrices to the same
  linear-sRGB luminance, so a wrong answer from the instrument cannot vouch for an invisible value
  again.

- **The firehose rate is shared state on `/demos/news` and `/demos/topk`, not a number each page
  sampled once.** Moving the rate slider in one browser left every other browser showing the old
  value until it was reloaded. The simulation was never the problem: the setter writes the value to
  Redis and the cron reads it from there, so the firehose really did change for everyone - it was
  the readout that disagreed, which is the more confusing failure, because two browsers sat at
  different numbers above an identical stream. The setters published nothing, and each page learned
  the value once at load. Both demos now have their setters publish to control topics that the pages
  subscribe to through streams, the same way every other shared value in these demos travels; topk
  carries speed and bias on a stream each, and each setter publishes only the value it set: a setter
  that also sent the other value would read it back first, and with replicas a copy read before
  another browser's change could arrive after that change and put the old value back on every page.
  The pages no longer seed those values from their page-load probe, which keeps one owner for each
  of them; the probe still supplies the genuinely fixed server config beside them (headline and
  summary limits, the item catalog). Guarded in both demos by a two-browser test that changes the
  value in one context and asserts the OTHER context's control moves without a reload, in both
  directions, plus the pause edge where the label takes its other branch. Asserting the event rate
  instead would not have discriminated: that already matched before this change.

- **A note you double-click is ready to type in.** The editor relied on the `autofocus` attribute,
  which browsers honour when the parser reaches an element rather than when one is inserted into a
  document that has already loaded. Double-clicking a note therefore replaced its text with a
  textarea that had no caret in it - the first keystrokes went nowhere, and it took a second click
  inside before typing worked at all. The editor focuses on mount now, and the caret goes to the end
  rather than selecting the content, since it opens on an existing note as often as on a new one and
  selecting would make the next keystroke destroy what is already there. The edit helper's
  `textarea.fill()` focuses the field itself, so a test double-clicks and then types, as a visitor
  does: it pins that the caret is in the textarea, that the characters arrive without touching the
  note again, and that reopening a note with content does not select it.

- **The demo switcher stays reachable on a phone.** Below 1024 it is a single compact row in normal
  flow at the top of the page, and demo pages run 1300-1800px tall - so after one screen of reading
  it was gone, and "hop to any other demo in one click at any width" meant scroll-to-top first. It
  is sticky now. That needed `overflow-x: clip` on the shell in place of `hidden`: `hidden` computes
  the other axis to `auto`, which makes the shell a scroll container, and a sticky child sticks to
  its nearest scrolling ancestor - so the switcher would have stuck to a box that scrolls with the
  document and gone off screen anyway. `clip` cuts the overflow without creating that container.

- **The offline composer's primary action meets the touch floor.** daisyUI sizes a default `btn` at
  2.5rem = 40px, under the 44pt minimum the rest of the suite holds via `pointer-coarse:min-h-11`.
  The toggle beside it had already been raised, so the two controls of the demo's scripted flow
  disagreed about the standard - with the primary action being the one that missed it.

- **The two schema-evolution panels put the same counter at the same height, and the page stops
  asserting a server version nobody sent.** The panels are an equal-height grid and daisyUI gives
  `card-body`'s paragraph flex-grow, so descriptions stretched and bottom-anchored the rows. The
  description was not the whole cause: at the tablet rung the right panel's title wraps to two lines
  and the left's does not, so the rows were offset by the heading as well. Both panels are subgrids
  of the section now, which aligns title, description and rows across the pair at every rung the two
  columns exist at. Separately, `onMount` swallowed a failed state call, leaving a permanently empty
  code box and a version chip still showing the *client's* default as though the server had
  confirmed it. The card now distinguishes three states - loaded, still waiting, failed - and the
  chip appears only once real state arrives. Forced in the test by dropping the call on its way out,
  since the reply carries a correlation id rather than the handler name and filtering the response
  would have matched nothing.

- **The checkout burst is visible as a burst.** `Promise.all` held all five results until the last
  one returned, so five rapid RPCs landed on screen as a single atomic `+1` - the copy promises five
  events and the visitor saw one, with nothing but a dimmed button in between, which on a slow link
  runs past the second where a page starts reading as broken. Each call now enters the history the
  moment *it* settles, and the button reports how many of the five have, so a burst still in flight
  says so. The pin slows the server's frames through `routeWebSocket`, because on localhost every
  reply settles within a millisecond or two and a bare click would sample the finished state - a pin
  on nothing.

- **The flash-sales coupon claim is one atomic step, so no crash can leave a holder against a pool
  that never moved.** Gating on `SADD` made the test-and-set atomic and let exactly one caller in
  the cluster reach the decrement, but the decrement was a *second* command - and the gap between
  them is a crash window: a worker dying after the add and before the decrement records a holder who
  took a coupon nobody paid for, with no compensating write left to run, and the exhaustion rollback
  had the same shape in reverse. The add, the decrement, the seed and the rollback are now one Redis
  script, which has no gap to die in. It returns its outcome (claimed / already a holder /
  exhausted) rather than letting the caller infer it from the pool value, because "already a holder"
  and "just claimed" can report the same number.

- **`/demos/todos-rollback` is usable, readable, and observable on a phone.** The add form could not
  wrap, so at 320px the input collapsed to roughly 70px with its placeholder truncated mid-word -
  the act every step of the page begins with happened in the smallest target on screen; the row
  wraps now, input on its own line with the buttons beneath. Five identical FORCED failures stacked
  five toasts, which on a phone rung cover the lower half of the viewport including the Todos card,
  during exactly the seconds the placeholders vanish - so the feedback destroyed the view it was
  reporting on; identical failures now coalesce into one counted row (`5x FORCED - ...`), keyed on
  the cause rather than the per-call label, and the alert is clamped to the viewport instead of a
  448px max-width no phone can hold. Under force-fail the server threw immediately, so a
  placeholder's whole on-screen life was one fast round trip and the demo's central observable was
  never actually observed - the artificial rejection is held 400ms, which is the artificial half of
  an artificial failure and costs the honest path nothing. And the row checkbox and remove glyph had
  no accessible name at all, so a screen reader announced unlabelled controls; both name their todo.

- **`/demos/checkout` promises what it demonstrates, points at the control that demonstrates it, and
  stops rebuilding its history.** The title said "under double-click" while `busy` disabled both
  buttons, so a literal double-click was absorbed by the page and never reached the server - what a
  visitor could actually perform was defended by UI lockout, not by the primitive, and only the
  scripted burst exercised same-key dedupe. It now reads "under a retry storm" and names the lockout
  outright, so the system image is honest in both directions. The intro instructs "Retry x5", but
  Place Order was the visual primary and came first, making the click magnet the *control* case -
  which increments the counter and shows nothing about idempotency; Retry leads now and carries the
  primary style, with Place Order secondary. And the history's each-key embedded the array index, so
  every prepend re-keyed every existing row and Svelte destroyed and rebuilt the whole list; it keys
  on content alone, which is already unique within one list. The pin for that last one stamps the
  existing rows and requires the same nodes afterwards, because a rebuilt list is indistinguishable
  from a preserved one by count or by text - with the index restored, 0 of 5 rows survive.

- **The chat lobby's room cards look like doors on touch, not only under a mouse.** The only
  interactivity cue was a hover background shift, and hover never fires on a touch device - so a
  first-time phone visitor could read the lobby as a static list of room descriptions and stall at
  the page's single required action. Each card carries a trailing arrow inside the link, asserted on
  a coarse-pointer context, which is the modality where the old cue was definitionally absent.

- **`/demos/schema-evolution` takes its counter value and its timestamp from one observation.** The
  handler read `Date.now()` and then awaited `HINCRBY`, so the pair it published came from two
  independent orderings: a replica that read its clock early and landed late published the HIGHER
  value under the EARLIER time. Across replicas it is worse than a reordering, because two workers'
  wall clocks are not the same clock and the stamps are not comparable at all. Both halves now come
  from Redis in one atomic script - `TIME` read between the increment and the write - so every
  timestamp on the page comes from a single clock however many replicas serve it. The reset stamps
  all three counters from that same clock.

- **Resetting `/demos/flash-sales` really does permit a fresh coupon claim.** The claim is wrapped
  in `live.idempotent` keyed on the visitor, and `resetSale` restored the pool and emptied the
  holders set while leaving that cache untouched - so a visitor who had already claimed got their
  first reply replayed with the handler never running: no `SADD`, no `DECR`, and a pool sitting at
  exactly where the reset left it. It read as a pass for as long as the page displayed the number
  the claim RPC returned, because a replayed reply carries the original one; the page displays what
  Redis holds, so the discrepancy is a failing assertion instead of a masked one. The claim now
  takes the same cluster-shared Redis store the checkout, chat and offline demos already use, under
  a `keyPrefix` this demo owns outright, and the reset empties it - last, after the pipeline, so a
  claim arriving mid-reset lands on the already-restored pool and only loses a cache entry it no
  longer needs. The store is also what the primitive needed on a cluster in the first place: the
  in-process default is per-replica, so a retry landing on another worker would cold-miss and claim
  twice. The spec pins both directions now - a reset permits exactly one more claim, and that claim
  is still deduped afterwards, so a reset cannot trade a stale cache for no cache at all.

- **The ops dashboard withholds every unsampled reading, not just the one that was impossible.** The
  adapter's transport pressure snapshot exists from process start with all fields at `0` and is
  overwritten when its ~1Hz sampler folds, so `/demos/ops` opened inside that window rendered
  placeholders as measurements. Only RSS was defended, by a rule that no live process weighs 0 MB -
  true, and unreachable for `publishRate`, `subscriberRatio`, `maxBufferedBytes` and
  `backpressuredConnections`, whose zero is the honest reading on an idle worker. The panel now
  branches on `pressure.sampledAt`, which dates the snapshot instead of guessing at it, and covers
  all of them at once: undated means the whole panel says so, and reports the same state under `npm
  run dev`, where no sampler runs at all. Because it is a timestamp it also separates readings that
  are merely old from readings that were never taken - a sampler that stops leaves real numbers
  behind, which is neither "no data" nor healthy - so the panel dates every reading it shows and
  says outright when the sampler has stopped folding. The age is computed on the worker that took
  the sample: `sampledAt` is that worker's wall clock, and subtracting it from a visitor's clock
  would report the offset between two machines as the age of a measurement. The assertion that a
  *reported* RSS is never 0 stays, now as the check that catches a placeholder reaching the page by
  some route other than the one that was closed.

- **The collab-editor's own CRDT selection row stays glued, like everyone else's.** The CRDT panel's
  whole claim is that a published range survives edits in front of it, and it held for every tab
  except the one that made the selection. `localSelections` stored the raw `{ start, end }` captured
  at publish time and the local row rendered straight from them, while every remote tab resolved the
  same selection through its anchor on each edit - so after a remote prefix edit the acting
  visitor's own row slid onto the wrong characters and the proof panel contradicted itself for the
  person most likely to be reading it. The local CRDT row now keeps the anchor (`body.anchorRange`)
  and re-resolves it (`body.resolveRange`) on every render, which is exactly what the room does for
  peers. The offset panel's local row still renders frozen numbers on purpose: that drift is the
  thing it exists to show. Note that `room.selections` could not supply this - it filters the local
  member out by design, so the anchor had to be retained page-side.

- **`/demos/flash-sales` shows the coupon pool Redis holds.** The page displayed the number the
  claim RPC returned, which on a replayed idempotent call is the cached reply rather than the
  current pool. The pool is now published, so every page shows what Redis actually holds.

- **`/demos/flash-sales` publishes the coupon pool instead of only returning it.** Two tabs on one
  identity claiming on separate replicas left the pool reading 48 where one claim had happened. The
  displayed number came straight from the claim's own reply, and a reply reaches only its caller, so
  a claim performed on the other replica had no way to correct the tab that did not make it. The
  pool is now a `merge: 'set'` stream, published by whichever replica actually performed the
  decrement, which is the only participant that knows the answer. Establishing that was the point of
  the exercise: removing the publish fails the cluster spec eight times out of eight, with the other
  tab reading `50` because its duplicate claim's `GET` races the winner's `DECR`. The claim also
  gates on `SADD` now, which is itself an atomic test-and-set, so only one caller can ever reach the
  decrement; the previous order read membership first and let both replicas decrement, leaving the
  pool transiently short and relying on the loser's compensating `INCR` to restore it, so a worker
  dying in that window retires a coupon nobody holds. That second change closes a durability window
  rather than a display one, and no test in the suite distinguishes it - with the publish in place
  the spec passes either way.

- **The abuse limiter no longer counts per-frame transport, which had made six demo pages
  unusable.** Moving the pointer on `/demos/multiplayer` raised `RATE_LIMITED` on nearly every
  frame, and the same fault sat under `/demos/arena`, `/demos/shooter`, `/demos/kanban` and
  `/demos/collab-editor`. The limiter counts user actions against a budget of 100 per 10 seconds,
  which is right for creating a note or placing a bid; a cursor move fires on every pointer event, a
  smooth command on every input frame, and a doc update on every keystroke, so ordinary use spent
  the whole budget in about a second while an actual abuser was unaffected. The exemption had been a
  hardcoded list of the board's three RPC paths, written before the framework generated any of these
  families, so every demo added afterwards was exposed to the demo's own limiter - the board escapes
  only because its cursors bypass the RPC pipeline entirely and never reach the check. Exemption is
  now by family (`__cursor/`, `__smooth/`, `__doc/`, anchored to whole path segments) in
  `src/lib/server/rpc-limits.js`, so a demo added later is correct without anyone remembering the
  list. Still counted, deliberately: `__reaction/emit`, which is a click and a spam vector rather
  than transport; stream subscribes such as `__cursors` and `__presence`, which run once per room;
  and every action a demo declares itself.

- **The arena legend's visitor colour is checked against a real visitor, and the notifications page
  stops crediting the wrong cluster mechanism.** The visitor row of the kind legend was only
  verified when another visitor happened to be drawn, which on a single-page run is never: spawns
  are scattered across the whole world and a client only receives what is inside its 420-unit
  interest radius, so the row that matters most - the teal dot that passes unexplained - went
  unexercised while the check reported green. A second visitor is now brought into range
  deliberately, by panning the spectate camera onto its position, and the equality is unconditional:
  no visitor drawn is a failure, not a skip. Separately, the activity note claimed that a schedule
  and its fire landing on different workers was the connection registry at work. It is not - that is
  the cluster-shared queue and the leader-gated cron distributing a job, while the registry's job is
  reaching a recipient's socket wherever it is connected, which is what the delivery badge reports.
  Teaching a mechanism through unrelated evidence leaves a confident wrong model, so the corrected
  attribution is pinned.

- **The arena kind legend and the dots it explains now read from one table, and the colours are
  measured.** The legend gained three labelled chips, but nothing tied a chip to the dot it
  describes: the chips were hand-written `bg-*` classes beside hand-written `fill-*` classes on the
  circles, two independent copies of the same intention. Either could be edited alone, and a legend
  that names the wrong colour is worse than no legend, because the visitor believes it. The kinds
  are now one array in the component that renders both the chips and the dot fills, so a row cannot
  drift on its own, and the remote dots carry `data-kind` so a test can tell an NPC from another
  visitor. The pin compares resolved colours rather than class names - it has to, since the chips
  paint with `background-color` and the dots with `fill` - and additionally requires the three chips
  to be three distinct colours, since a legend that paints two kinds alike distinguishes nothing
  while satisfying every equality. The "another visitor" row is checked whenever such a dot is on
  screen, which a single-page run usually has none of: another visitor appears only inside this
  client's 420-unit interest radius, and spawns scatter across a 2400x1600 world, so forcing one
  would buy a slow and flaky test for the case the shared table already settles.

- **The closing aside on `/demos/outbound-webhooks` stops clipping its declaration token.** The
  intro token was taught to wrap; the longest token on the page, the whole
  `live.webhooks.outbound(...)` declaration in the closing aside, was not. It reads as prose with
  spaces in it, which is how it was passed over - but the clipping risk is not a token's total
  length, it is its longest unbreakable run, and `live.webhooks.outbound(['demos:outbound:orders'],`
  contains no space at all. It overhung its container by 44px at 412 wide, losing characters off the
  content edge exactly as the intro token used to. Both tokens are now measured the same way, by
  geometry rather than by class: a `break-all` class assertion is satisfied by a `whitespace-nowrap`
  sitting beside it while the token clips as badly as ever, which is measured at 768px of overhang,
  so only the rendered line boxes settle it. The measurement compares `getClientRects()` against the
  parent's content box, because `<code>` is a non-replaced inline box whose `scrollWidth` and
  `clientWidth` are both defined as zero - the obvious form of the assertion reads 0 <= 0 and passes
  whatever the token does.

- **`/demos/shooter` keeps Enter working on focused links, and stops crediting the rewind for
  something it does not do.** The keyboard fire path added for visitors without a pointing device
  bound Space and Enter at the page level and skipped a named list of elements - inputs, textareas,
  buttons - which did not include anchors. A focused link therefore fired a shot and had its
  activation cancelled, so every link on the page and in the surrounding layout became inoperable by
  keyboard: one WCAG 2.1.1 gap closed by opening another. The handler now asks whether anything
  owning those keys has focus rather than listing what to skip, so a control added later cannot
  silently lose them. Separately, the latency slider's copy described a mechanism the transport does
  not implement. It claimed that shots land up to 400ms because the rewind covers the delay, and
  start missing past 400ms because the rewind clamps at `maxRewindMs`. Neither half is how it works:
  a shot's render-time is stamped inside `shoot()` when the send leaves, so a delay invented on the
  page never enters the server's rewind age and the cap cannot be reached from the app side at all.
  Shots do keep landing through most of the slider's travel, but because the target orbits are slow
  enough to keep the drift inside the hitbox, not because the wait is being compensated. The page
  now says that, in the caption, the intro and the module header, and the extended slider range no
  longer promises a boundary it cannot produce.

- **`/demos/multiplayer` picks roster and cursor label colours you can actually read.** The label
  rule weighted the gamma-encoded sRGB bytes with the BT.709 coefficients and compared the result
  against a threshold of 150. That is not how sRGB luminance works - the channels have to be
  linearised first - and a luminance threshold is not a contrast ratio in any case. Teal landed at
  147.9 on that scale, just under the line, so it chose white: 2.49:1, against the 4.5:1 WCAG asks
  of normal-size text, which is what a roster chip and a 10px cursor tag are. Blue came out at
  3.68:1 and orange at 2.80:1. For those draws a visitor simply could not read who was in the
  lounge, on one of the five surfaces the page advertises. The rule now computes real relative
  luminance and picks whichever of black or white measures better against the background; across the
  ten identity colours the worst case is 4.70:1. The previous dark candidate could not have fixed it
  either - restricted to it and white, three of the ten colours had no readable choice at all, which
  is why the fix uses true black. The rule lives in `$lib/label-contrast` with unit coverage over
  the whole palette, because a browser test only ever draws the single colour its visitor happened
  to get.

- **`/demos/pagination` keeps its Load more button under your finger, and reports the server's
  paging state rather than its own assumption.** Each load merged 25 rows above the button,
  displacing it about a viewport downward, so exhausting the 200-entry log meant click, long scroll,
  hunt, eight times over; the rows now grow inside their own scroll region and the control does not
  move at all. That button was also a borderless `btn-sm` - 32px, indistinguishable from the caption
  beside it, and readable as a status line rather than the unit's headline interaction - and is now
  a full-size primary action with the 44px coarse-pointer floor. The `hasMore` caption was a
  hardcoded `true` that only ever updated on a click, so until the visitor pressed anything it was
  rendering the client's own initializer as though it were server state; it starts as "waiting for
  the first page" and syncs from the store on every frame, which also makes the suite's existing
  `hasMore: true` assertion mean something for the first time. The cursor readout is new but
  deliberately partial: it states `next cursor: null` once the feed is exhausted, and names the `{
  offset }` shape while pages remain, because the client store retains the cursor without exposing
  it and printing a reconstructed offset would be inventing a reading. Timestamps are pinned to
  two-digit 24-hour fields so a 12-hour locale cannot overflow the fixed time column into the seq
  beside it.

- **`/demos/offline` shows the queue as the visitor's own words, and stays honest when the
  connection is genuinely gone.** A mutation queued while offline appeared nowhere but an
  incremented counter, so during the demo's own hero flow - post three entries offline, reload,
  reconnect - the guestbook looked like it had swallowed them and the durability claim had to be
  taken on arithmetic. Queued posts now render as ghosted rows with a "queued" chip at the head of
  the list and retire when the server answers. They carry a different attribute from confirmed
  entries, which is load-bearing rather than cosmetic: the suite's exactly-once assertions match
  confirmed rows only, so a local echo can never stand in for a server round trip. The status card
  was driven by the in-page simulation toggle alone, so under a real network loss it kept reporting
  "Connected." during precisely the scenario the demo exists to show; it now reads the client's own
  connection state, names the outage, and distinguishes the opening handshake from an outage so no
  page load flashes a false alarm. That mapping lives in `$lib/offline-connection` with unit
  coverage, because the connecting window is a startup state no browser test against a warm server
  can reach. The composer's placeholder was also its only label - "(works offline)", the sentence
  that sells the unit, was clipped at 320 and vanished the moment anyone typed - so the input has a
  real accessible name and the promise is ordinary copy beneath it. The checkpoint readout glosses
  its own engine vocabulary, and the offline toggle is full button size with the 44px floor instead
  of a third smaller than the Post button beside it.

- **`/demos/tenants` teaches from where the visitor stands, and spends its alarm only where it is
  earned.** The lede narrated from an Acme-active viewpoint while every first-run visitor arrives
  with no tenant at all, so the page's opening sentence described a state they were not in; it now
  points at the switcher, and re-reads itself once a tenant is active. The site-wide isolation
  caveat had the opposite problem: a saturated amber field rendered unconditionally, making it the
  loudest thing on screen precisely while the condition it described was false - and leaving no
  salience change left for the moment every demo page really is isolated to one tenant. It is
  neutral while that is hypothetical, amber only while it is true, and names the tenant when it is.
  The note composer's placeholder was doing a label's job: clipped mid-clause on every sub-768 rung
  and gone entirely the moment anyone typed, leaving assistive tech nothing but a
  placeholder-derived name. The scope clause is now a real accessible name and the placeholder is
  short enough to survive 320 intact. The pad title reads "Acme scratchpad" in the same vocabulary
  the switcher uses rather than the raw id, while the server-trusted readout keeps showing the id it
  actually read back, because that is precisely what it is for. The empty pad came off the metadata
  floor too - it is the entire first screen in a scope nobody has written to yet.

- **`/demos/ops` stops inventing readings it never took.** Absent fields rendered through `?? 0` as
  measured zeros - "RSS MB 0" is a number no live process can produce, and every counter read 0
  before the first poll resolved rather than saying it had nothing yet. Absent now renders as `-`
  while a genuine measured zero still renders `0`, so the dashboard's numbers mean what they say.
  The background-machinery rows became a real two-column grid with non-wrapping values: as a
  justified flex row they wrapped independently on narrow cards and a label's tail ended up beside
  the previous row's value. Units moved into the stat labels ("max buffered KB", "PSI cpu-some %"),
  which both fixes the `0KB` unit jam and keeps the four posture stats on one baseline where the
  column is narrow. The healthy pressure badge reads "no pressure" instead of "NONE", which sat
  beside "protection: normal" and bound to the wrong noun. The admin-plane curl line gains a Copy
  button and a scroll hint - it was clipped mid-token on phones with nothing signalling the rest
  existed.

- **`/demos/outbound-webhooks` narrates its retry window and puts errors where their actions live.**
  The demo's most instructive seconds - deliver, 500, retry, retry, dead-letter - used to happen
  invisibly between 3-second polls; placing a failing order now shows a live strip naming the order
  and the running backoff ladder, polls fast until the dead letter lands, and retires the strip when
  it does. Timestamps carry milliseconds, because the whole retry ladder fits inside two wall-clock
  seconds and second-resolution stamps printed every attempt as the same moment. Errors split per
  card - a replay failure reports beside the Replay button instead of two cards above it, and a
  background poll hiccup can no longer overwrite either. The replay buttons rise from btn-xs to real
  button size with the 44px coarse floor, the DLQ card names the APIs it exercises (getDeadLetter /
  replayDeadLetter), and the intro's long code token wraps instead of clipping at narrow content
  edges.

- **`/demos/multiplayer` tells its surfaces apart and reads on every user color.** The live headline
  and the editor rendered the same sentence twice with nothing naming which was which; both carry
  labels now ("Live value" / "Your editor - focus takes the advisory lock"), and the input's
  placeholder is gone because the mirror keeps the field non-empty so it could never display - the
  lock-state line is the visible truth the tests now assert instead of a placeholder attribute
  nobody ever saw. Roster badges and cursor name tags pick their label color from the background's
  luminance instead of fixed white-on-anything, which was unreadable on pale identity colors. The
  reaction bar gains outline chrome, a caption naming what a tap does, and the 44px floor on coarse
  pointers; the canvas dresses itself as interactive (border, crosshair, readable caption) and
  invites fingers as well as pointers, here and in the intro. A typing echo fires next to the input
  - the roster's indicator sits a full viewport away on phones.

- **`/demos/collab-editor` shows the drift instead of asserting it, hears touch selections, and
  stops throwing the caret.** A published offset range now carries the text it covered at publish
  time (the offset wire passes extra fields verbatim; the CRDT anchor wire cannot carry app fields
  and does not need to - staying glued is its proof), so once an edit lands in front of the range,
  every row rendering the frozen numbers says `selected "X"` / `now covers "Y"` in warning color, in
  the selecting tab and every peer alike. Selections publish from one document-level
  `selectionchange` listener instead of the per-textarea `select`/`keyup`/`mouseup` trio, which
  never fired for touch selection handles or a collapsing tap, so a phone visitor's published range
  went permanently stale in every other tab. A remote edit used to throw a focused caret to the end
  of the textarea; the textarea value is now written by an effect that owns it outright (no template
  binding), so it still sees the old selection when a change arrives, maps it through the same
  prefix/suffix diff the edits use, and writes value and caret together - while the published
  offsets deliberately stay frozen, because republishing the mapped range would quietly un-drift the
  offset panel exactly when its owner is watching it. The two-tab script is a numbered three-step
  list between the header and the controls instead of a sentence buried mid-intro; the intro names
  the panels (Offset / CRDT, not left/right) and points at the selection rows, since no in-textarea
  highlight exists; the empty state leads with the action at readable size and contrast; and Clear
  meets the 44px floor on coarse pointers.

- **`/demos/cluster-cron` says who the leader is instead of making the visitor prove it.** The
  "Current cron leader" cell carries a "this instance" badge when the newest tick belongs to this
  worker (before, verifying the page's central claim meant prefix-matching hex ids across two
  cells), and the leader-status badge derives live from the tick stream instead of freezing its
  mount-time value, so a takeover flips it for the rest of the session. The lease key renders quoted
  so its literal value stops reading as a third "leader" status field. The per-row "(this instance)"
  annotation - one bit repeated thirty times, and the exact label that crushed to "(th ins" at 320px
  - is gone; the badge hue carries ownership and a one-line legend states the mapping once. A new
  "The wiring" panel shows the three-line `createLeader` + `configureCron` + `live.cron` setup the
  page teaches, and corrects the prose's `live.configureCron` to the `configureCron` export that
  actually exists. Tick times pin two-digit 24h fields so 12-hour locales stay inside the fixed time
  column (covered by an en-US-forced spec). The takeover recipe drops its warning tint - it is a
  recipe, not a hazard - so the live tick log stays the strongest center on the page, and it ends
  with a normal-size pointer to the durable jobs demo, previously reachable only through a faint
  aside link.

- **Board presence stopped sticking at "1 here" after the last member left.** The board list renders
  a presence badge per board, and the Redis presence extension treats any subscribe to a
  non-`__presence:` topic as a member JOIN - so every card observing a board's roster was counted as
  a member of it. `PresenceBar` already owns the real lifecycle (join on mount, leave on cleanup),
  so the app's subscribe hooks now skip the plugin join for the bare `board:<id>` topic and let the
  observer path authorize through `platform.checkSubscribe` instead. Sub-topics (`:notes`,
  `:settings`, `:activity`) and socket close are unaffected.

- **Lobby rosters and owner succession release on an explicit unsubscribe.** This app owns the
  adapter's `unsubscribe` hook, which REPLACES the framework's rather than composing with it, so
  realtime's managed-topic drain never ran on a wire unsubscribe and only fired at socket close: a
  visitor who left a table stayed on its roster, and an owner who left never handed the room on. The
  hook now chains `unsubscribe` from `svelte-realtime/server` before the extension's presence
  cleanup.

- **`/demos/arena` reported "of 0 entities" on non-authority replicas.** The HUD denominator came
  from a module-level cell written by the smooth authority's tick, but `SO_REUSEPORT` gives no
  guarantee that a page's RPC lands on the process running the authority, so three replicas out of
  four answered zero. The tick mirrors catalog-size changes into Redis and the RPC reads the shared
  value, cached for a second per process so a polled HUD line does not become one Redis round trip
  per open tab, and falling back to the local cell rather than surfacing an infrastructure error if
  the read fails.

- **Re-uploading an identical file no longer double-counts its bytes or strands an order entry.**
  Ids are content-addressed, so the second upload of the same file appended a duplicate list entry
  and added its size to the shared byte counter again, permanently inflating the total against the
  50 MB cap. Append and remove are each one atomic Redis script now, as is each eviction step -
  previously a replica that read a record just before another replica removed it still subtracted
  its bytes, and once the counter went negative the byte cap stopped being enforced and the page
  rendered a negative total. The stale counters repair themselves on the next append or removal. The
  page's notification list is also keyed per notification rather than per file, so a repeat upload
  cannot collide with itself and blank the banner.

- **`/demos/privacy` no longer claims to have published when it has not.** The protected aggregate's
  initial serve is an un-noised zero seed, and the wire cannot distinguish that from a real held
  value, so a pristine server rendered `0.00 (last published value)` for a publish that never
  happened. The round RPC reports whether this process's aggregate has actually crossed k, and the
  card holds until it says so. The flag is deliberately per-process, matching the lifetime of the
  in-memory aggregate state it describes: a cluster-wide durable flag would outlive that state and
  tell a restarted replica's visitors "published" while showing them the seed.

- **`/demos/chaos` no longer mixes two runs in one strip.** A new run restarts tick ids at 1, and
  with a keyed CRUD merge those rows overwrote the previous run's in place while its later rows
  survived - so the tick counter, delivered count, and empirical drop rate were read off a stale row
  until the new run reached 60 ticks. Starting a run now refreshes the stream first.

- **`delta.fromSeq` results actually merge.** A `delta.fromSeq` bridge must return `{ event, data,
  seq }` envelopes: a `replay: true` array response is fed straight into the client's merge, which
  dispatches on `envelope.event`. The from-seq demo returned bare rows, which carry no `event` and
  silently applied nothing - the tier had never rendered a row.

- **Readability and layout fixes across the gallery.** The navbar's end cluster no longer paints
  over the wordmark between 640 and 1023 (the online count and colour picker wait for `lg`), and the
  wordmark truncates rather than being covered. Demo explainer asides were 12px at 50% opacity -
  about 3.4:1 on light, under the AA bar - and now render at 14px / 70%. The board canvas
  empty-state hint derives its ink from the board's own background rather than the theme, at an
  alpha that clears 4.5:1 on all six palette values. Hostile board titles truncate instead of
  widening the page (and the create field caps at the length the server already enforced). Plus
  per-page fixes at phone and tablet widths: the chaos decision strip fits 60 cells at 320px,
  pagination rows wrap and confirm an append through a live region, the pressure shed log scrolls
  instead of clipping its reason column, `flash-sales` stock badges stop being clipped, `lobbies`
  inputs carry real labels, and `tenants` shows the effective wire topic.

- **Demo purge crons now actually run (they never had).** The general (every 30 min) and upload
  (every 5 min) purge crons lived in `src/lib/server/demo-purge.js`, outside `src/live/` - the only
  tree the realtime codegen scans to emit the cron registry - so `live.cron()` attached its schedule
  but nothing ever registered or ticked it. Weeks-old chat and other demo content accumulated in
  prod as a result. Moved both crons into `src/live/_purge.js` (registered form: `export const X =
  live.cron(...)` with the env kill-switch enforced in the handler instead of a ternary the codegen
  regex would not match); the boot-time eager demo import moves with it. Defense in depth: chat room
  LISTs now carry a 2h backstop TTL refreshed on each push (`src/live/demos/chat.js`), so an
  abandoned room self-expires even if a cron regresses. Regression guard: `npm run check` now fails
  if any `live.cron(` is defined outside `src/live/` (`scripts/check-cron-registration.mjs`).
  Verified: the built registry emits `__registerCron("_purge/purgeAllDemos")` / `purgeUploadCron`,
  and a 1-minute-interval production run logs `[demo-purge] tick at ... (failed=0)`.

- **`/demos/multiplayer` reactions no longer snap back to spawn or revive on each tap.** The
  reaction bar rendered the server's bounded reaction ring keyed by object identity (`{#each
  room.reactions as r (r)}`). Every push re-keyed the whole list, so Svelte tore down and rebuilt
  every emote node and restarted the float animation: emotes already floating snapped back to their
  spawn point and already-faded ones reappeared. The page now reconciles the ring into a
  locally-keyed list - a stable id per genuinely-new frame, dropped on a timer once its animation
  has run - so a tap appends exactly one emote and leaves the others floating undisturbed. A new
  `demos-multiplayer.spec.js` case guards it by asserting the first emote's float animation keeps
  advancing across a second, different tap instead of rewinding toward zero.

- Workers compare the jobs tables with the schema the installed `svelte-adapter-uws-extensions`
  expects, through its read-only validator, before the task runner starts and every 30 seconds
  after. A table behind the extension, or ahead of it after a rollback, stops only the task runner:
  `/demos/jobs` says which table differs, `/healthz` stays 200 and reports it as `checks.jobs`, and
  the log names the table, the difference and `migrations/`. A comparison that cannot run changes
  nothing. `scripts/deploy.sh` runs the same comparison with the new image after the migrations and
  before any replica is replaced, and stops the deploy on a difference. The previous check only
  confirmed that the tables existed, so an extension upgrade that needed a new column booted
  cleanly, reported ready, and then failed the dispatch, recovery and cleanup sweeps on every
  interval.

### Security

- The newsroom webhook reserves up to two pending requests per network on each worker and counts
  body timeouts against the network's invalid request allowance. Each network can publish up to 12
  of the 120 new stories allowed per minute.

- **Forget me ends the session before it erases anything.** It deletes the session behind the cookie
  with its capacity slot and closes every other socket that carries the identity, on every replica,
  with the protocol revocation close (4403 `session_revoked`); the caller's socket answers only the
  erasure until it closes. Before, the erased visitor's cookie stayed a working bearer for up to 30
  days and their name, colour, org and tenant stayed in Redis. Replicas learn of a revocation from a
  capped Redis stream they each read from their own position, so one that is reconnecting at the
  time closes the sockets when it is back. Afterwards the page drops the dead cookie and offers a
  reload as a new visitor; when the erasure fails, the same tab can retry it.

- **Forget me erases the identity in every tenant scope, and an erasure that does not finish says
  what it already erased.** It runs `live.forget` once for no tenant and once for each demo tenant,
  whichever tenant the session carries, and also takes the visitor out of the privacy demo's round
  of contributors. Before, it erased framework state only in the session's current tenant, so the
  cached draft and the other per-user framework rows left under another tenant stayed behind with no
  way to reach them again, and the trace log was deleted before an erasure that could still fail,
  while the failure hid that the log was gone. Now FORGET_INCOMPLETE lists the parts erased and the
  parts left, and pressing Forget me again finishes it. The trace log stays one list per identity,
  built in one function. The page states this contract, lists what the erasure removes, and lists
  what it cannot reach without scanning shared lists (chat messages, board notes, auction bids and
  the rest) with how long each one stays.

- **Visitors can no longer post into the members-only chat room, and no org's audit log is open to
  another.** The subscribe gate kept everyone out of the room, but `sendMessage` had no room check,
  so calling the RPC directly wrote into the room's store. `sendMessage` now asks the same topic
  gate as the subscribe and answers FORBIDDEN before the room's store or any publish is touched (a
  call with an idempotency key still takes and releases its idempotency slot first). The audit gate
  admitted only its two known org names to check, so `audit:<any other slug>` streamed to everyone
  while appending to it was refused; it now refuses every `audit:<slug>` that is not the session's
  org, `appendEntry` asks the same gate, and the purge reads its organization list from the same
  registry. The gate also refuses a topic still in tenant wire form after the connection's own
  tenant is stripped, since tenancy never comes from topic text.

- A session that carried a tenant could read another org's audit log and enter the members-only chat
  room: the subscribe gates compared tenant-prefixed wire topics against patterns written for plain
  topic names. The gates now run inside the hooks `realtime()` returns, which refuse other tenants'
  topics and hand the gates the topic as handlers name it. Presence and cursor joins made by those
  hooks use the tenant's own wire topic. The server refuses to start when `realtime()` returns no
  subscribe hooks.

- Legacy identity cookies retain display-profile hints but receive a fresh server-generated visitor
  ID, preventing impersonation through a forged cookie.

- `@sveltejs/kit` moves from 2.70.2 to 2.70.4, which closes two advisories: a `reroute` hook that
  rewrites a malformed pathname no longer crashes the server with an unhandled `URIError`
  (GHSA-mw6w-2fmv-pvw3), and a protocol-relative module import can no longer be resolved during
  server-side route resolution (GHSA-rqp5-r3wg-vg35).

- **`npm audit` reports zero vulnerabilities: `@sveltejs/kit` 2.60.1 to 2.70.2, `vite` 7.3.5 to
  7.3.6, and four transitive advisories closed with it.** The kit bump clears the two
  remote-function advisories (neither reachable here - no `*.remote.js` module exists, nothing
  imports `$app/server`, and the feature is off by default with no `experimental` block to turn it
  on), and the vite bump widens the esbuild range so `esbuild` moves 0.27.7 to 0.28.2, closing the
  dev-server file-read advisory. `cookie` needed an `overrides` entry rather than riding along: kit
  2.70.2 still declares `cookie: ^0.6.0`, which cannot resolve 0.7.0, so the assumption that the kit
  bump carries it is wrong and the lock is pinned to 0.7.2 explicitly. Three further high-severity
  advisories that no alert had been filed for - `undici` (8.5.0 to 8.10.0, a direct dependency),
  `postcss` (8.5.14 to 8.5.26) and `nanoid` (3.3.12 to 3.3.18) - are closed in the same pass,
  because `npm audit --audit-level=high` is a CI step and leaving them would keep that step red on a
  repo whose alerts had just been declared triaged.

- **A WebSocket handshake that carries no `Origin` is refused where a canonical origin is
  configured.** The adapter compares a handshake's `Origin` against the deployment's `ORIGIN` and
  answers a mismatch with 403, but a handshake with no `Origin` at all is a different case: its
  check returns "allowed" for that whenever an `upgrade` hook is exported, on the grounds that the
  application will authenticate the client itself. Exporting a hook therefore turned every
  non-browser client into an unconditional admit, and this one only validated the identity cookie's
  shape. The hook now refuses an Origin-less handshake (401, the status the adapter gives a hook
  rejection) and logs the refusal with its source address. The policy keys on `ORIGIN` being set
  rather than on `NODE_ENV`, because the production build is run with `NODE_ENV=production` in
  places that are not public deployments - the local e2e tier builds and runs exactly that way - so
  `NODE_ENV` does not separate a deployment from a laptop and a configured origin does. A checkout
  with no `ORIGIN` keeps the previous behaviour, so a fresh clone still runs with no configuration.
  `WS_ALLOW_ORIGINLESS=1` re-admits them for a deployment that genuinely fronts non-browser clients.
  Browsers always send `Origin` on a handshake, so no visitor loses a connection; the load
  generators under `test/e2e` now send one derived from the URL they were pointed at, which keeps a
  single generator correct against a local instance and against a deployment without being told
  which it is addressing.

- **Responses carry `Content-Security-Policy: frame-ancestors 'self'`, and a request whose `Host` is
  neither the canonical name nor a loopback name is refused with 400.** The framing directive is the
  half that stands on its own: an origin comparison can say nothing about a page embedded in a
  frame, because the socket such a page opens is same-origin by construction and correct on every
  check. Only the framing directive addresses that shape. The `Host` check is the weaker half and is
  worth being plain about - anything sitting in front of the server rewrites `Host` trivially, and
  the common proxy default already sends the upstream's own name, which passes unchanged. What it
  catches is a front end that forwards the client's `Host` verbatim. Loopback names are always
  accepted so container health probes, the local e2e tier and `npm run preview` address the server
  directly as before, and both checks are inert until `ORIGIN` is set.

- `/demos/kanban` draws a card's color dot only from a six-digit hex color and shows the grey
  fallback for anything else. Card records come from every visitor's replica and the server merges
  them without reading them, so a modified client could store a color with CSS declarations
  appended. Svelte writes a style directive into `cssText` unescaped when the element mounts, so
  those declarations applied on every visitor's board: a full-page overlay, or a background image
  that reports each visitor to another host.

- The `/demos/jobs` list stream carries only a failed task's error name, message and string code,
  cut to 64, 200 and 64 characters. The task runner stores the thrown error with its stack, and the
  list is public, so every subscriber received the build's server chunk paths and the runner's
  internal call chain.

- Field-performance collection stores each sample in fixed histogram buckets instead of one Redis
  field per submitted value, and all replicas share a budget of 120 samples per minute and 20,000
  per UTC day, admitted in the same script that counts them; a sample past it is answered `429` and
  not counted. Samples are anonymous, so any sender could previously grow a day's aggregate by one
  field per distinct value and grow the export with it. The export now reads a fixed set of keys and
  fields, the request body is read no further than 16 KiB, and the README states that submitted
  samples are unverified. Exported distribution values are bucket upper bounds, and the collector
  version is now `2.0.0`. Collection stays off by default.

- `/demos/notifications` accepts only a visitor id as a recipient, and the scheduled queue holds at
  most 200 pending notifications, 5 per sender id, checked in the same Redis script that adds one; a
  full queue answers `FULL`, and the page shows the reason instead of the code. Any non-empty string
  used to be accepted as a recipient and stored with each scheduled entry, so a sender could park
  close to a megabyte per notification, and the once-a-second scheduler read and parsed the whole
  queue on every tick. The scheduler now takes only due entries from a due-time index, at most 25
  per tick, and a failure while recording one fired entry no longer stops the pushes of the rest.
  Each entry's sender is stored beside it, so the script that fires, cancels or purges an entry
  releases the sender's slot without reading the entry back. Text and names are cut without leaving
  half of a surrogate pair, and a lone surrogate from the client is replaced with U+FFFD. A
  scheduled-queue hash left by an earlier version is dropped, not fired, by the first scheduler tick
  that leaves the due-time index empty.

- `/demos/chat` room names are limited to letters, digits, `-` and `_`, up to 64 characters, and at
  most 200 rooms are open across the cluster at once besides General, Random and Private. A room is
  admitted into a shared room index in the same Redis script that writes its first message, and the
  room guard admits it the same way before a join, so the message lists, topics, presence rosters
  and lobby entries all stay within that bound; a room leaves the index two hours after its last
  message, visit, or occupancy renewal, while its message list expires two hours after its last
  message. Any visitor could previously mint a room key of any length for every name they tried, and
  the purge scanned the whole keyspace and read every room it found. The purge now trims indexed
  dirty rooms in bounded batches (up to 8 messages from each of 4 rooms per tick, leaving room
  reservations intact). The room page explains a refused room name or a full chat and disables
  sending.

- `/demos/pagination` keeps at most 200 appended entries past its 200 seeded ones. The append that
  goes over removes the oldest appended entry in the same Redis script and announces it as deleted,
  so the demo keeps working while the list stays bounded. Appends used to grow the list until the
  next scheduled purge, which then read the whole overflow in one reply, and an append landing
  between that read and the trim was removed without a deleted event, leaving a row in connected
  lists that no longer existed. The purge now reads and trims in one script. The page says how many
  appended entries it keeps.

- `/demos/todos-rollback` checks its 200-todo cap in the same Redis script that adds a todo, so
  concurrent adds on several replicas can no longer all pass the check and overshoot it. Toggle and
  remove read the row in JavaScript and commit through a compare-and-swap script, so a toggle no
  longer writes back a todo that a concurrent remove or purge has just deleted, and the purge runs
  as one script that announces exactly the todos it removed, where an add landing between its read
  and its delete used to vanish without a deleted event.

- `/demos/auctions` holds a seller to three active lots under concurrent listing. The cap counted
  the seller's lots in one call and listed the new lot in another, so six simultaneous listings from
  one seller could all see room and five got through. A per-seller reservation set is now checked
  and written in the same Redis script that lists the lot, and released by the script that settles
  it; a reservation stops counting 30 seconds after its lot should have settled, so a run that died
  with its replica no longer holds the slot. A bid arriving after its lot settled no longer writes
  the lot back into the active list.

- `/demos/upload` accepts at most 1024 chunks per upload and refuses the next one before it reaches
  the chunk store. The 50 MiB byte cap did not bound how many chunks a client sends, so tiny chunks
  multiplied the hashing, the shared idempotency keys and the hash list each file record keeps.
  Workers also stop keeping their own set of every chunk hash they handled: with Redis the shared
  idempotency store is the only record, and without Redis a window of the 4096 most recent hashes
  stands in for it. That set used to grow on every worker except the one running the purge.

- `/demos/upload` spends one unit of a cluster-wide hourly budget of 50,000 for every chunk that
  creates a new key in the shared chunk store, counted in one Redis script; a chunk the store
  already holds costs nothing. Past the budget the new chunk's slot is released, the upload fails
  with a message saying the hourly budget is spent, and nothing is recorded for it. The per-upload
  chunk cap bounded one upload, but upload starts are limited only by the general RPC budget, so
  chunk keys, each kept for an hour, could pile up without limit across uploads; now at most two
  hours' budgets of them exist. Refusals are counted in `demo_upload_chunk_budget_refusals_total`.

- `/demos/news` accepts a signed webhook body only within five minutes of signing and counts each
  story id once: one Redis script records the id, appends the story and trims the list to its
  24-story cap, so a replayed body is answered `Ignored` and adds nothing. Any visitor could
  previously get a signed body and post it again and again, each time adding a copy, and the list
  grew past its cap until the next cron tick trimmed it. Stories the cap drops are announced as
  deleted at once. The trending windows keep counts for at most 64 story ids, so the lifetime
  leaderboard no longer holds every story id it ever counted.

## Testing and tooling

- The Kanban refusal test counts distinct mounts after a deletion. A rejected upload needs only one fresh copy. The replay test closes its Redis client even when replay setup fails.
- Two editor tabs keep a selection open through rotation and check that the replacement text has no old selection. The Redis suite checks a failed first sync alongside a mounted peer.
- Flash sales tests return to the page during peer claims, interrupt a membership lookup with an unavailable service or a lost connection and hold a reply across a reset. Kanban checks a failed reconnect while a delete dialog is open.
- Board replicas track the Redis replay position separately from the last note update delivered
  in each scope. A new replay position invalidates cached and pending snapshots for the joining
  visitor. A reload confirms the current replay epoch so later updates from an older epoch cannot
  replace the refreshed notes.
- Checkout tests hold back the visitor identity, interrupt the count read and verify the reason, focus, retry time and storage announcements across recovery. A local Redis outage test opens checkout while storage is down, then verifies that recovery sends only the order placed afterwards.
- The gallery shares one retrying subscription per requested stream. Notifications wait for a
  connected recipient list before saying nobody else is online. Auctions retry both the active
  lots and recent results feeds so bidders see the server confirm their bids after an outage.
  Temporary Redis read failures carry the same cooldown as an admission refusal.

- Auctions skip bidders who leave or erase their profile while the server reads the list.
  A named invitation goes only to the selected bidders who are still online. The seller sees
  when the invited names changed. Unanswered invitations count only after dispatch.
- Browser tests check the name and color in the first and returning visitor's HTML, the byline after cookie refusal and the header while disconnected.
- Arena panning verifies the camera reaches the world boundary. The empty resume test uses the keyboard to pause again before the next live tick.

- The pause test holds animation callbacks until a live row arrives, then checks the frozen list and the cursor sent on resume.
- A real Redis replay read checks delivery labels on the public ticker, both tenant tickers and an unrelated stream.

- Replay checks cover unconfirmed storage in one scope and observe the pause countdown during the gap.

- The replay storage test drops the Redis reply after the write and completes a handover while the previous publisher is still waiting.

- Counter tests hold one or two resets until the following tick and compare both tenant connections with the visible ledger. Delayed and failed replies exercise local history retention.

- The privacy browser test reconnects and checks that a snapshot without a release marker stays hidden, even after a confirmed release and a separate positive round hint.

### Added

- Redis checks compare counter, field budget and session expiry with Redis time. The admission
  concurrency check opens the connections before taking the ledger lock and reports database errors
  with their original SQL status.

- Flash-sale recovery checks recognize both stock levels and a sold-out catalogue.

- The socket fixture checks the initial storage update. The npm build probe now verifies failure
  propagation and the Docker context check covers character classes in exceptions.

- A Redis integration test publishes through the application replay factory and checks the one-hour
  expiry on both events and resume metadata.

- Build checks exercise the npm entry point and Docker output exclusions while allowing changes
  to npm display preferences and comments in any language.

- Repeating the hour-long board check clears its previous Playwright artifacts while keeping
  live runs and separately saved observations.

- The sequence feed test checks that replacing the replay buffer triggers one reload and that the
  next pause recovers through replay.

- Five [two-minute cluster tests](../FEATURE-QUALITY.md#shared-streams-on-separate-replicas) check
  peer updates and WebSocket traffic limits on thirteen demo pages.

- Cluster tests verify that erasures on alternating replicas advance the shared generation for both
  privacy windows exactly once.

- The optional [hour-long board check](testing.md#observing-a-board-for-an-hour) measures browser
  performance across backgrounding and reconnects.

- The [board traffic check](../FEATURE-QUALITY.md#board-traffic-during-sustained-movement) exercises
  shared edits, presence and cursor delivery for three minutes.

- The [shared document test](../FEATURE-QUALITY.md#shared-editor-and-kanban-traffic) checks edit
  delivery and traffic across replicas for two minutes.

- The host suite checks the effective Compose listener and build settings with Docker Compose.

- Browser tests verify that client-side navigation reuses the socket and that the server releases
  sockets from replaced documents.

- Linux browser tests fill the descriptor table of a production worker and verify that pressure
  readings recover on the same instance.

- The deployment guide explains dual-stack proxies and how watcher counts recover when a replica
  rejoins. Redis tests cover expired remote counts.

- The main browser suite uses the production session renewal interval. Only the renewal test starts
  a worker on a five-second interval.

- Browser tests check chat room admission and message retry while the server is still counting older
  rooms.

- Both the default browser suite and the two-replica suite check that other addresses can still make
  calls when one network reaches its RPC limit.

- The repository guide maps the live handlers, cleanup tasks and test suites, and documents the
  default 8 ms cursor interval and deletion undo.

- The browser test instructions include the Chromium installation step and Docker requirement.

- The setup guide lists the supported Node.js and native server platforms, PostgreSQL test version
  and Redis or Valkey requirements.

- The auction cluster tests wait until the seller can see the intended bidder. The Redis gallery
  test controls its background refresh while it simulates a paused worker.

- The Ops cluster test waits for both dashboards to subscribe and takes a fresh reading on the other
  worker after opening a stream.

- A two-replica browser test keeps the gallery open through two minutes of shared board edits and
  verifies occupancy after an observer misses a departure while disconnected.

- The collaborative-editor cluster test checks that a new visitor receives the document written on
  another replica before joining.

- Collaborative-editor cluster tests verify cold-replica document hydration inside the persist
  debounce window and pre-join selections across replicas in both offset and CRDT modes.

- Pressure-ticker unit tests exercise genuine Linux descriptor exhaustion under a 128-FD limit
  across leader-active, initial-unavailable, follower, and healthy-control paths, verifying recovery
  without a crash.

- Lobby cluster coverage has two members each reload twice, once back onto their replica and once
  onto the other one. After every rejoin, and again once the presence grace has passed, the table
  count must equal the roster, and the table must disappear when both leave.

- `npm run qualify -- <candidates.json>` tests packed tarballs of `svelte-adapter-uws`,
  `svelte-adapter-uws-extensions` and `svelte-realtime` together before they are published. It
  checks each tarball against the sha512, sha1, name and version the candidates file lists, installs
  the three by path into a disposable copy of the demo at its current commit, runs the unit,
  integration, CRUD, presence, cursor and four-replica cluster scenarios there, and writes a JSON
  report with a result per scenario and the integrities it ran against. The report names the commit
  that was copied: its id is read once, and the copy is exported by that id.

- Board cursor tests require a remote cursor to be drawn where its user points, to come back when a
  user who held still moves again, and to stay current through minutes of taking turns and of both
  users moving at once.

- Board client tests cover acknowledged topic use and cursor suppression before participation is
  ready.

- Board browser coverage exercises a real production replica restart mid-session, verifying
  same-document reconnection, catch-up of peer edits made during downtime, presence restoration,
  bidirectional edits, and remote cursor rendering.

- Privacy coverage follows a real minute rollover and verifies the first new submission replaces the
  closing window's count.

- Cluster coverage checks cursor delivery to an idle board visitor before their first pointer move.

- From-seq tests resume the fromSeq stream through an answer with nothing missed, then require the
  next resume to ask from the page's own cursor and fill the gap without delivering a row twice,
  also with the replay buffer's counter for that topic set ahead of the application seq.

- Cluster coverage resumes a visitor whose session carries a tenant from the replay buffer on a
  replica that does not run the cron.

- Unit tests run the app's subscribe gates inside the hooks `realtime()` returns, for a connection
  with a tenant and one without, and check what is refused and which topic the presence and cursor
  plugins join. The tenant tests for the audit logs, the private chat room and board arrangements
  also check that the socket subscribed on the tenant's wire topics.

- Wire tests drive the org audit log and members-only chat room gates over raw sockets, without a
  tenant and with each tenant. Stream reads, writes, room presence and the chat lobby exercise the
  app gate; raw subscribes (and resume on the visitor's own audit log) to topics the app gate
  allows, sent before the corresponding stream RPC grants them, prove the adapter's strict grant
  check is armed, with the same calls after the stream RPC as positive controls; foreign-org,
  nested-tenant and private-room wire frames verify those topics stay closed. Access checks include
  an allowed operation on the same connection. Unit tests run the gate through the batch subscribe
  hook, pin that a refused post touches neither the room store nor a publish, and statically check
  that no derived stream, effect, aggregate, replay, or delta is declared over the audit or chat
  topics.

- Erasure tests drive Forget me over raw sockets and the real session store: other tabs and replicas
  close with 4403, the old cookie resolves to a new identity over HTTP and WebSocket, the session
  and its capacity slot are gone, concurrent and repeated erasure both end revoked, and a replica
  cut off from Redis during the revocation closes the socket once it reconnects.

- Undo feedback tests execute the announcement helpers, require a persistent status region outside
  the toast, and keep countdown text outside live announcements.

- Shooter timing tests verify click-time stamps on the real transport and cancellation of queued
  shots on navigation.

- `npm run test:redis` runs session-capacity integration tests in a disposable pinned Redis
  container with an isolated loopback port.

- CI runs `npm run test:redis` in the verify job, after the Postgres integration tests. The Lua
  scripts behind the caps and budgets were only tested on a developer's machine before.

- Backup verifier tests cover quoted COPY table names, incomplete trailing sections and unsafe
  backup-directory names.

- CI runs the PostgreSQL undo integration suite with migrations in a disposable database.

- CI runs the functional cluster tier on four replicas for pushes and pull requests, with
  failed-test artifacts retained for 14 days. Diagnostic probes stay opt-in and receive separate
  replica targets from the local harness.

- Touch-target coverage measures hydrated controls as well as server-rendered controls, waits for
  delayed stylesheets, and verifies the scripts-off context independently of the application CSP.

- Alarm tests reject missing, null and infinite fire times after a refused fire, with distinct
  labels for missing keys and stored null values.

- Cron registration tests cover mixed whitespace at each call boundary and ignore identifiers that
  only end in live.

- **Connection diagnostics on the e2e connection wait, plus a sweep probe.** `waitForWS` installs a
  probe for the duration of the wait that records the connection-status timeline and every WebSocket
  the page opens, including each socket's URL and how it ended; a timeout now reports that timeline
  instead of only naming the selector it gave up on. It also logs a `[ws-slow]` line for any connect
  that passes but exceeds 2000ms, so a run yields evidence about its slow tail rather than only
  about outright failures. The status timeline is sampled rather than observed because the navbar
  swaps the whole icon element between `Wifi` and `WifiOff` across a status change, and a
  `MutationObserver` bound to the old node would go deaf at exactly the transition worth seeing. The
  socket URL is what separates "the app never connected" from "the app's connection was ignored" -
  in dev the page also holds Vite's HMR socket, which opens immediately and never closes, and
  without the URL the two are indistinguishable. New `test/e2e/_ws-connect-probe.spec.js`
  (diagnostics tier) cycles the demo routes and reports the time-to-connected distribution, lost
  attempts, and per-route worst cases.

- **The connection wait reports a page that never booted, instead of the socket it never opened.** A
  wait now also watches, from Playwright's side, the requests the page fails to load and the errors
  it raises, and names the fault outright: an `/_app/immutable/` asset that fails
  (`ERR_NO_BUFFER_SPACE` and friends) or a `Failed to fetch dynamically imported module` error is
  reported as `PAGE NEVER HYDRATED`, with the failing URL. The in-page probe cannot see any of this,
  because a page whose client bundle never loaded has nothing left to ask; the evidence exists only
  outside it. Where there is no direct evidence the report falls back to the shape a dead bundle
  leaves behind - no app socket constructed and a status that never left its server-rendered value -
  and hedges that reading as inferred, since "never booted" and "booted but could not connect" have
  opposite fixes. A wait that passes while a request failed underneath it now logs `[ws-fault]`: the
  browser retried an asset and won, which is the same exhaustion that loses the race when it does
  not, and a pass/fail gate discards exactly that near miss.

- **A multiplayer presence probe that measures convergence instead of asserting it once.** New
  `test/e2e/_mp-presence-probe.spec.js` (diagnostics tier) pairs two fresh browser contexts in the
  `live.multiplayer` room and waits for each to see the other, in a loop, reporting the failure rate
  with a Wilson interval and the convergence distribution among successes. On a failure it dumps
  both sides' rosters, because an empty roster cannot by itself distinguish a join that was never
  published from one delivered in only one direction, and those have different fixes.

- **Undo does not reverse the board's layout actions, and the test says so.** The four FAB actions
  move every note for every visitor, so each asks for confirmation and says the change cannot be
  undone. Ctrl+Z after a shuffle leaves the shuffled positions in place, both on the acting screen
  and after a reload.

- **The schema-evolution error state now has a test that can actually reach it.** The page gained an
  honest message when the state RPC fails - the registration snippet and the server-version chip
  come from that one call, and both are withheld rather than guessed at - but nothing exercised it,
  so the markup existed and no evidence said it ever rendered. The regression now closes the socket,
  which is what makes the RPC genuinely reject, and asserts the explanation appears, names its
  cause, and that *both* withheld things stay absent: the empty `<pre>` that was the original
  complaint, and the subtler one, a version chip reading "server version: 2" from the client default
  as though the server had confirmed it. Swallowing the error again fails the test with the element
  not found.

- **A wait that clears the connection gate now says what the page asked for.** The connection probe
  proves a socket opened. Past that point, a wait that times out on the first thing a page renders
  from live data reported only the selector it gave up on - and the explanations left have different
  owners: a subscription never sent is the client, one never answered is the server, one refused is
  authorization, and one answered means the data arrived and the page did not render it. `watchWire`
  records the RPC traffic from Playwright's side (the stream requests a page sends, the replies that
  correlate back by id with their topic and row count, and the topics delivering afterwards), and
  `waitForData` attaches the verdict to the timeout. The board canvas and the flash-sales product
  cards, the two waits seen failing in this shape, now go through it, each filtered to the one
  stream it depends on: unfiltered, the report can only say that *some* subscription succeeded,
  which is equally true of a page showing nothing. Three guards keep it honest about its own reach -
  a record installed after the socket opened reports `NO EVIDENCE` instead of accusing the page, a
  filter matching no stream names the streams that were requested rather than reporting a typo as a
  page fault, and a spec that intercepts its own socket is refused outright, since the relay a route
  handler opens carries the very reply the handler withheld from the page. The verdict and the frame
  accounting are a pure module (`test/e2e/wire-report.js`) with unit coverage, which is what
  exercises the two states a browser cannot be driven into without mocking the socket - the
  arrangement the report declines to speak for. New `test/e2e/_subscription-shape-probe.spec.js`
  (diagnostics tier) prints the live frame shapes the accounting is built on. The verdict is now
  also driven from a real timeout in a real browser, which is where it had been weakest: every
  previous exercise of the successful reading formatted the report after a wait that PASSED, and the
  branch attaching it to a failure only ran in specs that intercept their own socket - the one
  arrangement the report declines to speak for. A test renders the cards, hides them without
  touching the socket, and waits again: the rows are delivered, present, and simply not on screen,
  which is the fault that reading describes. It pins the verdict and excludes the other five by
  name. Of the four owners this is the only one reachable in a browser without interfering with the
  wire, which is why the other three stay with the pure module. The integration at the sites is
  pinned through the wrappers the specs actually call, not only through a wait staged beside them:
  the flash-sales gate (now shared in `test/e2e/flash-sales-helpers.js` rather than private to one
  spec), the board gate a spec calls after its own goto, and the board wrapper that owns its
  navigation each get their timeout forced - the element hidden by stylesheet, the socket untouched
  - and each must attach the verdict to the error it throws. A wrapper quietly reverted to a bare
  visibility wait still times out on a hidden element, so without these pins the diagnostic could be
  removed from every site while the suite stayed green; reverting any one wrapper now fails exactly
  its own test, on its own assertion.

- The local cluster harness can run four replicas, with arena coverage that follows individual
  visitors through interest entry, removal and re-entry on every process.

- Board undo tests reject additional page-clock writers that could keep an idle countdown running.

- Undo restore tests reject a second existing board without consuming the original receipt.

- Compose build-context tests reject continued short-form paths and drive-qualified Dockerfiles.

- Touch coverage measures hydrated board controls and the rename editor, paces route visits within
  one visitor's 100-RPC/10s allowance, requires HTTP 200 status (or explicit live-control gates on
  kanban/flash-sales) and settled reply-bearing RPCs with zero unexpected refusals (including
  `RATE_LIMITED`), and verifies route-owned controls outside the shared navbar (or explicit route
  markup on control-free routes).

- Undo receipt tests cover deletion through a second existing board and preserve unexpired receipts
  during cleanup.

- Cluster tests cover every configured cron replica and wait for auction push delivery.

- **The collab-editor intro's panel naming is now pinned by a test.** The copy already named the
  Offset and CRDT panels rather than placing them left and right, which is what makes it survive the
  sub-`lg` layout where the panels stack and a position refers to nothing - but nothing asserted it,
  so the positional wording could return unnoticed. The guard is in two halves because only one of
  them defends the change: asserting both panel names appear would still pass with "the left room"
  restored *alongside* them, so the assertion that actually fails is the absence of positional words
  in the intro.

### Changed

- The idle traffic report counts simulated views separately from story maintenance and measures
  elapsed time with a monotonic clock.

- Cluster tests pan four Arena cameras together, verify that events were missed before resuming the
  sequence feed and wait for the actual Top K minute boundary. The counter check reports elapsed and
  wall time separately.

- The hour-long board check records socket closes and connection health if a note edit fails. It
  keeps note text and close reasons out of the report.

- CI allows an hour for the full verification job. Individual test deadlines and retry settings are
  unchanged.

- The local setup and test instructions are linked from the introduction. The migration reference
  groups commands and conventions separately from the numbered SQL files.

- Redis integration tests whose names end in `.monitor.test.js` now run one file at a time after the
  ordinary test process exits, so MONITOR observations never overlap unrelated test traffic.

- The live connection limit tells refused visitors which capacity was reached and lets the browser
  retry. The admission test now holds the limit through five retries and checks that the tab
  reconnects within five seconds of a slot opening.

- **Every positive connection wait routes through `waitForWS`.** Nine `.text-success` waits across
  `performance.spec.js`, `websocket.spec.js`, `demos-forget.spec.js` and
  `demos-forget.cluster.spec.js` had been hand-rolled, so they carried none of the diagnostics above
  - which is why the one connection failure of the last validation run produced no probe report at
  all. The negative waits (`toHaveCount(0)`, asserting a page is disconnected) are deliberately left
  alone. `waitForWS` also returns its probe snapshot now, which is what lets a test assert against
  it.

- **BREAKING (local e2e): every tier now runs the production build, never `vite dev`.**
  `scripts/run-local-e2e.mjs` builds once and starts `build/index.js` for all tiers; the dev-server
  path and `startApp`'s `production` parameter are gone. Debugging against the dev server is still
  possible by running `npm run dev` and pointing Playwright at it through `BASE_URL`. Two reasons.
  First, the dev server intermittently failed to hydrate a page: the SSR HTML rendered, Vite's own
  HMR socket connected, and the app bundle never booted, leaving the page with no app socket, no
  pending retry, and a connection status still on its initial value - so it never recovered at any
  timeout, and the gate reported a `waitForWS` failure against a page whose JavaScript never ran.
  Measured at roughly one open in 900 while cycling routes, and zero in 80 opens of a single warm
  route, which is why re-running a failed spec in isolation always "passed" and cleared code that
  was never at fault. Second, and larger: the demo serves WebSockets through
  `svelte-adapter-uws/vite` in dev and through the adapter's production handler when built, so every
  tier except `stress` and `destroyer` had been validating a WebSocket implementation that is never
  deployed.

### Fixed

- Failed Playwright projects keep their traces, screenshots and videos in separate directories under
  `test-results/srd-build-<pid>-<timestamp>-<tier>/` until the same tier runs again or you remove
  them.

- Browser tests now read shared topics and events in grouped messages, coalesced topic IDs and arena
  clock replies.

- New board links spell the German sharp s as ss. Browser tests check duplicate titles and verify
  both note controls stay visible below the text.

- The News, Notifications, and Shooter cluster tests now observe client entry requests from the
  start of navigation. A failed entry download can use the existing single recovery reload.

- The replay pause test now checks for changes after the pause takes effect while another visitor
  continues to receive events.

- The field performance browser test checks an idle navigation and a measured interaction
  separately, so a qualifying click on a slower machine is counted correctly.

- Large-board arrangement tests now verify that PostgreSQL inserted all 331 notes before opening the
  board, so a cached empty snapshot cannot hide the fixture.

- Browser tests now handle a delayed flash sale and a product update in the same frame, recognize
  batched tenant-pad snapshots, and reorder control updates without forwarding the firehose through
  the test runner.

- Database and browser tests select native PostgreSQL and Redis images on ARM64. The drag replay
  test waits for the Redis monitor to catch up before measuring writes.

- The `/demos/flags` stepper test reads the rollout the server pushed back from the checkout tile's
  own element. Its text match also found the stepper's draft label, so it passed before any echo
  arrived and failed on two matches when the echo was quick.

- The cross-replica multiplayer cursor test scrolls the canvas into view before pointing at it, and
  fails with the off-screen coordinates if a target would still land outside the viewport. Typing
  into the headline below the canvas had left the first target above the window, so the pointer
  stopped at its last on-screen step and the test read that as a cursor arriving short.

- PostgreSQL note-undo integration tests apply every numbered migration to their isolated schema
  using the deployment runner's migration discovery.

- **The two re-dressed controls now have oracles, and the FAB tests stopped naming colours.**
  Changing Shuffle to neutral and Dismiss to ghost made the warning vocabulary coherent with nothing
  committed to keep it that way; both are now pinned as the *absence* of `btn-warning`, so the rule
  holds while the replacement hue stays a design choice. Three further FAB tests located their
  actions by `.btn-secondary`, `.btn-accent` and `.btn-info` - a renamed action passed as long as
  something kept the class - and now click by the label a visitor reads.

- **The undo suite now says what it actually measures.** Every existing undo test reads the note
  count in the same tab that pressed the key, which is the only tab where a local snapshot restore
  shows - so all of them pass unchanged whether or not undo reaches the server, and it does not.
  `notesStore.undo()` restores the client's own snapshot of the stream: it issues no call, publishes
  nothing, and a reload shows the note still deleted. A new test pins that, asserting both halves -
  the local view restores, and the deletion survives a reload - so the suite records the behaviour
  that is true rather than the one a shared board implies. It uses two notes deliberately: with one,
  the post-reload assertion would expect zero, which a page that has not finished loading satisfies
  just as well as a genuinely deleted note, and the assertion would pass without the server being
  consulted. When undo is made real or withdrawn, this test fails and has to be rewritten, which is
  the point of pinning it.

- **The rehydrate reload is gated on the entry bundle, not on any failed script.** The predicate
  that authorises a mid-test reload accepted every non-aborted request whose resource type was
  `script`, plus anything matching `/_app/**.js`. That is not proof the client never booted: a page
  whose JavaScript is already running can lose an unrelated or lazily-injected script, and on such a
  page the reload destroys whatever state the spec had established - so a genuine connection failure
  was being relabelled `PAGE NEVER HYDRATED` and its retry budget burned, which is the timeout bump
  wearing a disguise. It now matches only `/_app/immutable/entry/<name>.js`, the one request whose
  failure cannot mean anything else. Route chunks are not a gap: when one fails the browser raises
  "failed to fetch dynamically imported module", and the existing error branch already catches that
  with proof of its own. Covered by a test in the direction the previous two could not see - both of
  those kill the entry bundle, so both describe pages that genuinely never booted, and neither can
  observe a false positive. The new one boots the page, breaks its socket, fails an unrelated script
  beside it, and asserts the page is not reloaded and not misreported; it fails against the old
  predicate, which reloads it.

- **The cluster k-anonymity test can no longer be killed by the round boundary it already tried to
  tolerate.** Every count on `/demos/privacy` is scoped to a tumbling wall-clock minute, and the
  cluster test drives the longest round-scoped sequence in the suite: seven submissions across two
  replicas, each waiting on a cross-replica publish. It read one fresh round and then ran bare, so a
  boundary crossing anywhere in the sequence threw and failed the run. The test already anticipated
  this - it reconfirms all three identities near the end "so this remains valid if the minute rolled
  over" - but every submission it makes throws on a rollover by default, which aborts the test
  before that reconfirmation can do anything. The sequence is now wrapped in the `inStableRound`
  helper written for exactly this, which retries the whole thing in the next window; the page setup
  stays outside the retry, because a second attempt has to re-submit from the same identities and
  recreating the contexts would introduce new ones. Widening the headroom instead would only move
  the odds: a minute is a hard ceiling on how much work fits in one window, and a sequence that
  waits for an aggregate publish per step has no guaranteed cost. The wrapper now guards the WHOLE
  body rather than only the steps that detect a crossing themselves: most of a round-scoped sequence
  never reads the round id, so a boundary presents through whichever step is running - a poll timing
  out on a count the tumble reset, a cohort assertion reading a restarted number - as an ordinary
  error the retry used to rethrow. On any failure the round is re-read: moved means the boundary
  explains it and the attempt is retried with the crossing named alongside the original failure's
  first line; unchanged means the failure is real and stays loud, so a genuine bug that coincides
  with a tumble costs one retry and then fails again in a stable round. The re-read is itself
  guarded, because a page that cannot answer must surface the original failure rather than a
  reporter error about the check. Both directions are forced by tests at both call sites - a staged
  crossing under an ordinary poll timeout is converted and the second window completes a real
  submission; the same failure in an unmoved round runs once and rejects as itself. Two
  phase-fragile tests in the same file also gained honest budgets: a fresh-round wait qualifies only
  in the first seconds of a minute, so an unlucky wall-clock phase legitimately costs most of one,
  and the default 30s test budget had turned that phase into a coin flip.

- **The local e2e harness reclaims containers left by runs that were killed.**
  `scripts/run-local-e2e.mjs` removes its Postgres and Redis containers in `cleanup()`, which covers
  a normal exit and SIGINT/SIGTERM but not a harder kill, and nothing else ever reclaimed them:
  eight were found still running, the oldest 29 hours old, alongside 677 dangling volumes holding
  about 16GB. The sweep now runs at STARTUP, the only placement that survives a kill, and keys on
  the creating PID that the container name already carries, so a container whose owner is gone
  cannot have a live one. A recycled PID reads as alive and its container is left alone, because
  concurrent harness runs are legitimate and deleting a running tier's database is far worse than
  leaving a leak in place. Container removal also passes `--volumes` now, so the anonymous volume
  goes with the container instead of accumulating invisibly. Selection logic lives in
  `scripts/orphan-sweep.mjs` with unit coverage, since `run-local-e2e.mjs` runs its whole pipeline
  on import and anything left inside it is reachable only by running a full tier.

- Board rename tests locate the labelled editor independently of its responsive width.

- Project checks include generated environment declarations and preserve type coverage for session
  identity and serialized maintenance sampling.

- Privacy test round pins restore the last id written by the page, including after a release and a
  new pin.

- **`npm run check` no longer parses the e2e harness's build output.** The syntax check walked
  `build-runs/`, where every harness run writes its build, so it ran `node --check` over built
  bundles, and during a tier over chunks still being written, which could fail the check on a file
  that is not source at all. It now skips `build-runs/` as it skips `build/`.

- **The unit suite no longer leaves lock fixtures in the temp directory.** Four of the build lock's
  tests each made a `srd-lock-*` directory and never removed it, so every `npm run test:unit` added
  four, one still holding a lock file. Each test now removes its directory when it ends, pass or
  fail, and a last test fails if one of those directories is still there.

- **The adapter-output config test supplies the build command's process inputs.** Its probe sets the
  Vite entry path, empty Node options and npm build lifecycle event before loading the config, and
  defaults `NODE_ENV` only when empty or unset. Config branches on those inputs are now checked
  against the output directory read by the build check.

- **The Docker build test rejects COPY flags that it cannot model.** In the build stage and its
  parent stages, only `--chown`, `--chmod`, `--from` and `--link` are accepted; flags such as
  `--parents` cannot silently change the file placement the test checks.

- **The Docker build test rejects parser directives it cannot model.** Comment lines declaring
  `syntax`, `escape` or `check` now fail the test, including mixed-case keys and whitespace around
  `=`.

- **A Docker build no longer ships the e2e harness's per-run builds as context.** `.dockerignore`
  left out `build/` but not `build-runs/`, where each local e2e run keeps its build until the run
  ends, so a `docker build` started during a run, or while a build the harness could not remove or
  had not yet swept was left there, sent those builds to the daemon and copied them into the build
  stage next to the source. `build-runs` is now ignored, and the build pin test fails if that line
  goes.

- **Both tenants specs share one connection wait, and the cluster one stops waiting blind.** The
  tenant readout is confirmed over the socket, so waiting on `tn-ws-pending` is a connection wait in
  app clothing - and the two specs had drifted: the single-instance one routed it through
  `waitForWS` while the cluster one waited on the marker directly, on both the open and the
  post-switch path. The post-switch case was the worse of the two, because switching tenant RELOADS
  (the resolver runs once per connection at upgrade), so it was a wait on a brand-new page's first
  socket with no diagnostics at all, sitting behind a `tn-active-tenant` check that comes back with
  the server-rendered document and says nothing about whether the client booted. Both specs now
  import the same helper from `tenants-helpers.js`, so they cannot drift apart again. The
  diagnostics were confirmed to fire on this route rather than assumed: forcing the wait to fail
  there produces the connection-probe block with its status timeline and socket list, which is the
  report the next real occurrence will carry.

- **The schema-evolution cluster spec asserts the guarantee that holds, and says why the other one
  is not asserted.** It made one claim out of two - that concurrent increments on separate replicas
  are atomic AND that both live clients then display the true value - so a red said nothing about
  which had broken, though they are different faults with different owners. Atomicity is now read
  through the loader (a reload against shared Redis, which answers what the store holds rather than
  which frame arrived last) and stays a gate. The display claim is not asserted: each replica
  publishes the value IT observed as an absolute row and the stream merges by key on arrival, so a
  client receiving 2 then 1 shows 1 permanently. Measured at 4 failures in 5 consecutive runs. The
  wire capture settles the mechanism - both frames arrive at both clients in opposite orders, so it
  is an ordering fault and not a lost publish - and the frames carry nothing a client could order
  by: `seq` numbers per-subscriber delivery, so the same logical event is seq 5 on one client and
  seq 4 on the other. It is not recorded as an expected failure either, because at 4-in-5 that
  reports "passed unexpectedly" on roughly every fifth run, which is a coin flip in the gate rather
  than a pin; the rate lives in the ordering probe instead.

- **Two concurrent e2e runs no longer corrupt each other's trace artifacts.** Playwright streams
  trace resources into `<outputDir>/.playwright-artifacts-N` and zips them when a context closes, so
  two runs sharing `test-results/` share that staging area - and one run's startup cleaning removes
  files the other is still writing. It surfaces at `context.close()` as `ENOENT ...
  traces/resources/<hash>.css` followed by "not a zip file, or file is truncated", on a test whose
  assertions all passed, and it names a file nobody has heard of; a full tier reported it as a
  failure of whichever spec happened to be closing a context. Each run now writes to
  `test-results/srd-build-<pid>-<timestamp>/` (new `PLAYWRIGHT_OUTPUT_DIR`, default unchanged for an
  ad-hoc `npx playwright test`), swept on a clean run and kept on a failing one so the evidence
  survives, with the same owning-pid sweep the containers and build directories use.

- **A concurrent build can no longer void a live e2e tier, or corrupt the build it is racing.** The
  harness gave every run its own containers but shared one `build/` directory, and Node ESM
  lazy-loads a route's server chunk on the *first* request to that route - so the on-disk tree is a
  live dependency of the running server for the whole tier, not just at boot. A second build in the
  checkout rewrote the chunk filenames the running server's manifest already pointed at; warm routes
  kept passing out of the module cache while the next cold route died with `ERR_MODULE_NOT_FOUND`,
  and everything after that ran against a half-replaced build with nothing in the output saying so.
  Each run now builds into `build-runs/srd-build-<pid>-<timestamp>/` (new `BUILD_OUT_DIR`, default
  `build`) and serves from there, so the served tree is immutable for the run's lifetime. Ownership
  is the pid, the convention the containers already used, so a directory left by a killed run is
  reclaimed by the startup sweep on the same evidence its containers are - the one placement that
  survives a hard kill. Builds also take a lock (`node_modules/.cache/srd-build.lock`) so two of
  them serialise instead of racing through the shared `.svelte-kit` and Vite caches: that collision
  surfaced as `failed to load virtual css module` for an untouched component, whose raw source was
  then handed to Tailwind and its leading HTML comment parsed as a CSS declaration - a message that
  sends the reader looking for a corrupt component there is nothing wrong with. A lock whose holder
  is gone is reclaimed automatically, so a killed build cannot wedge the checkout.

- **`waitForBoardReady` is a gate that can fail.** Around sixty call sites across twelve specs
  opened a board and then called a helper that could not report anything: both of its waits ended in
  `.catch(() => {})`, so a timeout was swallowed and it returned as though it had succeeded; the
  element it waited on was the `h1`, which is server-rendered and says nothing about whether the
  client ever booted; and what remained was an unconditional 500ms sleep. A page whose bundle never
  ran passed through in half a second, and the failure surfaced thirty seconds later on whatever
  locator the test touched first. It now waits on the connection itself (inheriting the probe
  diagnostics, so a dead bundle is named rather than inferred) and then on the client-rendered
  canvas, unswallowed. The transient loading spinner stays best-effort on purpose: a fast board may
  never show one, so its absence is not a failure. Proven load-bearing by pointing the canvas wait
  at a selector that never appears - the board specs then fail inside the helper rather than
  downstream.

- **`npm run check` is green again.** The deployment smoke test's upgrade handler read `.port`
  straight off `server.address()`, whose type is `string | AddressInfo | null` because a Unix-socket
  listener reports a path rather than a host and port. `svelte-check` rejected it, and because
  `check` runs over the whole repo, that one line failed the gate for every change regardless of
  what it touched - which is the state that teaches a reader to wave the gate through. This listener
  is always TCP, so the string case cannot arise; it narrows to null and refuses the handshake
  anyway, that being the safe reading, since the alternative compares the request's `Origin` against
  a URL ending in `undefined`.

- **The cluster tier's flash-sales, from-seq and pressure specs assert what their pages actually
  render.** None of that tier's three deterministic failures reached a cross-replica assertion.
  `from-seq` required every row's message to contain `#<seq>`, but the message renders as the bare
  phrase with that suffix stripped, because the seq owns its own column - so the check failed on the
  first replica's own rows, before the two were ever compared. `pressure` opened by clearing the
  shed log, and the clear control is honestly disabled when the log is already empty, which on a
  freshly flushed keyspace it always is - the click waited out the full timeout on a button that
  could never become actionable. `flash-sales` gated on the stress tally appearing, but the page
  zeroes that tally *before* firing the burst, deliberately, so the FIFO drain is visible while it
  runs - so its appearance times the click rather than the outcome, and the badges were read
  mid-burst. The shared stock was never oversold; it was measured early. Each spec now carries the
  expectation the same demo's single-replica spec already encodes: the rendered-message contract,
  the clear-only-when-non-empty guard, and completion as the button leaving `Running...`. The
  cross-replica comparison in `from-seq` also gained the durable row's stored timestamp, exposed as
  a raw `data-ts` attribute beside the formatted clock, because once the seq is stripped from the
  message the surviving comparison is a pure function of the seq each page is already displaying,
  and would agree even between two replicas reading entirely different stores. The rendered clock
  cannot stand in for it: `toLocaleTimeString` discards milliseconds, so two genuinely different
  rows written inside the same second render as the same string, and an equality on that text stays
  green while the replicas disagree.

- **The board and schema-evolution specs wait for a live client before they drive it.** Thirty-eight
  navigations across six specs went from opening a page to clicking and typing on it with nothing in
  between that a server-rendered page could not satisfy. Five of them were not ungated by oversight:
  they call `waitForBoardReady` on the line after navigating, which reads as a readiness check and
  cannot fail - both of its waits end in `.catch(() => {})`, the element it waits on is
  server-rendered, and what remains is an unconditional 500ms sleep. A page whose client bundle
  never ran passes through it in half a second and the test proceeds to drive a page that will never
  answer, which surfaces thirty seconds later as a timeout naming a CSS selector. Each navigation
  now waits on the connection itself, which also routes these specs through the connection-probe
  diagnostics, so the next occurrence reports a timeline and names the failing asset instead of a
  locator. A reload is a full navigation and leaves the client just as dead, so the two
  `page.reload()` paths are gated as well: `note-operations`, which had been leaning on
  `waitForBoardReady` alone, and `schema-evolution`'s `reloadMigrated`, which three tests call
  immediately before clicking. Blocking the bundle on the reload only - with the HTTP cache
  disabled, since the production build's immutable assets would otherwise be answered from disk and
  never reach the abort - turns `v2-card expected 3, received 0` into a readiness failure attributed
  to the reload with the dead chunk named. With the client bundle blocked, the wait now stops in
  fifteen seconds with the dead script named instead of timing out on the canvas selector after
  thirty.

- **The auctions specs wait for a live page before they type into it.** Two tests walked from
  page-open straight to a real interaction without ever gating on the client being up, and every
  assertion they made on the way is satisfiable by the server-rendered page: the "alone here" badge
  shows whenever nobody else is present, the two empty states are what empty lists render, and the
  submit button's own label carries the server-rendered bidder count. A `fill()` that lands before
  hydration sets the DOM value while the component's state never sees it, so the submit button stays
  disabled and the test spends thirty seconds retrying a click on it - reported as a disabled
  button, which reads as a validation bug rather than as a page that was never ready. Both now gate
  on the page's own readiness before interacting, and the listing test additionally waits for
  `push-ready`, which means the socket is open AND the push handler is installed - the path a
  listing actually travels. With the client bundle blocked, the listing test now stops in fifteen
  seconds and names the cause as a page that never hydrated, with no socket ever constructed.

- **The e2e connection probe re-arms per wait instead of replaying the first one.** Each wait ended
  by stopping the probe's sampler but left the probe installed, and the installer bailed out early
  whenever it found one. A second wait on the same page - every reconnect test, every repeated wait
  after a mid-test operation - therefore got the FIRST wait's timeline, with every timestamp
  measured from a `t0` that could be minutes in the past and no samples taken since that first
  cleanup, plus sockets that had already been accounted for. It now resets the same probe object
  rather than building a new one, which keeps the single `WebSocket` wrapper in place: wrapping
  again per wait would nest the constructors, and each nested layer would record into whichever
  probe it had closed over instead of the live one. Covered by a regression test that fails on the
  exact staleness - two waits reporting an identical `t0`.

- **The checkout reset test stopped reading its baseline before the value arrived.**
  `/demos/checkout` delivers one fact two ways: the RPC history row is local state appended when the
  response returns, while the big counter only moves when the live stream's publish lands. The reset
  test clicked Place Order, waited for the history row, and read the counter as its baseline -
  sampling a number the publish had not reached yet. The publish then arrived during the
  confirmation round trip, so the assertion that a *dismissed* reset changes nothing compared a
  settled count against a stale baseline and failed with an off-by-one, intermittently, depending
  only on whether a sub-100ms round trip won. The baseline is now read before the click and the
  increment is waited for, which is what the two tests above it already do.

- **The privacy demo's tests no longer straddle the round they are measuring.** Everything on
  `/demos/privacy` is scoped to a tumbling wall-clock-minute round, and at the boundary the raw
  window restarts at zero - which the page renders as no panel at all, so the count reads as 0
  rather than as "a new window". `waitForFreshRound` guarded only against inheriting a round that
  had already reached k; it read the seconds remaining and never used them, so it would hand back a
  round with three seconds left and the following five-submission sequence would be counted into a
  window that then tumbled away. It now requires a round that has *just* tumbled, not merely one
  with time left: a submission waits for an aggregate publish, so five of them cost around 25
  seconds against a 60-second round, and 20 seconds of headroom was measured still straddling. Both
  conditions become true together at every boundary, so the wait costs at most one round.
  Deliberately fixed at the helper rather than by making the submission assertion tolerate a reset,
  which would have retired a real check.

- **The from-seq replay probe no longer fails on cron drift before reaching its subject.**
  `test/e2e/_from-seq-replay-probe.spec.js` waited for exactly twenty rehydrate events before
  exercising the pause and resume it exists to capture. That count is a function of how long the 1Hz
  cron has been ticking when the page opens, and nothing controls it - the harness gates each tier
  on the cron having STARTED, never on it having produced a given number. Three runs settled at
  twenty, sixteen and four, so the probe reported a red diagnostics tier for a few seconds of drift
  while its actual subject went unexercised. It now waits for the count to stop moving and reports
  where it stopped, with a floor of merely greater than zero: a smaller fixed number would be the
  same mistake one size down.
