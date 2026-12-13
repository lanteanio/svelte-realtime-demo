# Resource limits and metrics

A **source** is the address the server sees after trusted proxy handling. One IPv4 address or IPv6 /64 shares a **network allowance**. A **keyed address digest** is a value computed from that address and a secret. It lets workers charge the same network without storing the raw address in the counter.

## Session admission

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

A change to the shared Redis HMAC key starts new anonymous buckets on subsequent connections.

The `/metrics` endpoint exposes `demo_identity_sessions`, `demo_identity_sessions_unconfirmed`, and `demo_identity_session_issuance_total` by result. Every replica reports the same Redis totals, so aggregate across replicas with `max` or read one replica. Session admission uses single-node Redis 7 scripts without hash tags. Existing 30-day sessions retain that lifetime, including sessions that older replicas confirm during a rolling deploy.

## Network and WebSocket admission

The public deployment binds to IPv4 and publishes no AAAA record. The current /64 grouping assumes that IPv4-only ingress. Revisit the source prefix policy before binding an IPv6 or dual-stack address or adding AAAA DNS. This also applies when a dual-stack proxy forwards IPv6 client addresses through `ADDRESS_HEADER` with `TRUSTED_PROXIES` configured, even if `HOST` stays `0.0.0.0`. An IPv6 ingress may need a broader bucket such as /48 to group address rotation across routed subnets.

HTTP and WebSocket admission use the adapter's client address. Configure `TRUSTED_PROXIES` when using `ADDRESS_HEADER` or `PROXY_PROTOCOL`. Without a trusted proxy allowlist, forwarded visitors share one source bucket and a worker can admit only 80 live sockets total. These visitors also compete for the same network budgets for RPCs, session issuance, boards, chat and newsroom publishes.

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
opens, closes, subscriptions and every publish. Use it briefly because a busy
board or firehose can generate many lines per second. Enable
tracing to record refusal spans. The local E2E load build under `build-runs/`
allows higher socket ceilings and disables upgrade rate limiting. The admission
tier (`npm run test:e2e:admission`) builds with the shipped limits and verifies
them against two local workers. An ingress run from one address against four
deployed workers can hold up to 320 concurrent sockets before accounting for
other visitors from that network.

## RPCs

The RPC limiter checks the visitor's 100-call budget before spending from the network address's shared 3,840 calls per 10 seconds. Cookie-backed and temporary visitors on the same address share the network budget across replicas and tenants. Stream subscriptions and document syncs count, including repeat syncs. Closing a mount stays available even at capacity. Per-frame cursor moves, note drags and document updates are exempt from the call count. Binary smooth commands pass through admission and require a registered smooth command handler.

Cold loads in fresh Chromium contexts against a local production build sent 2 to 11 budgeted RPCs per page across 37 routes. Counting outgoing calls through one second after WebSocket connection gave 4 on the home page, 7 on the example board, 4 in general chat, 10 on News and 11 on Top K. The shared budget allows 12 calls for each of 80 sockets on each of four workers. A single visitor or the anonymous group still has the separate 100-call limit.

## Collaborative documents

Realtime accepts unsigned 32-bit mount IDs. A connection can hold up to 128
mounts per document and 1,024 in total.

Kanban and the collaborative editor accept updates of at most 8 KiB.
Reconnecting sends all offline edits together with the document's deletion
history and pending changes in one update. The 8 KiB limit applies to
that combined size. Redis meters 64 KiB per visitor and
128 KiB per IPv4 address or IPv6 /64 in each 10-second window across
both pages, all replicas and tenant scopes. Visitors without a cookie on
the same network share one visitor allowance.

Each document starts fresh daily at 02:00 UTC or when it reaches 448 KiB
of retained state, including deleted items and pending changes. This
leaves 64 KiB below the 512 KiB hard cap while workers switch. A document
also resets when syncing a visitor with no new edits would upload 7 KiB
or more. That leaves at least 1 KiB for new edits on a normal reconnect.

In a local test, a new visitor edited one of the two pages every minute
for 24 hours, giving each page 720 active visitors. Each Kanban visitor moved
a card twice and renamed it, and three out of four deleted their cards.
Each editor visitor typed 200 characters and cleared the text.

| Page | Retained state | Upload on a fresh join |
| --- | ---: | ---: |
| Kanban | 82,643 bytes | 5,763 bytes |
| Editor | 25,249 bytes | 6,483 bytes |

At twice that rate, the sync history triggered a reset at 896 Kanban
visitors and 797 editor visitors, before either upload reached 8 KiB.

Open tabs switch documents automatically. A reset discards unsynced edits
and clears the previous board's undo actions. A tab that was offline
receives the new version before it can upload any edits to the old one.

Refused writes do not reach the document, its Redis snapshot or peers.
The editing tab reloads the affected document from shared state and
displays the reason. Unrelated Kanban drafts and undo actions stay available.

## Board storage

Replicas using PostgreSQL share these retained-storage limits for board and note writes. The in-memory fallback applies the same limits to its process-local data.

| Scope | Boards | Notes | Retained bytes |
| --- | ---: | ---: | ---: |
| Deployment | 256 | 8,192 | 8 MiB |
| Board | 1 | 384 | 512 KiB |
| Visitor | 8 | 512 | 768 KiB |
| Network address | 16 | 512 | 512 KiB |
| Network address on the example board | - | 96 | 128 KiB |

Both cookie-backed and cookie-less connections use the network share. Visitors
without a session cookie also share the visitor allowance for their address.
Board and note records keep a network stamp derived from a keyed address digest
until the records are removed, including after Forget me detaches the visitor's
own stamp. On `stress-me-out`, each address can use at most a quarter of the
board's note and byte limits. This extra share applies only to notes and undo
receipts on the example board. Other boards still use the ordinary limits.

Note storage includes archived notes and undoable deletions. The retained charge for a deleted note is released when its undo receipt is removed. The byte charge includes UTF-8 text and fixed row overhead. A write that would grow an exhausted budget returns `FULL`; a smaller edit can still release capacity. The protected `stress-me-out` board keeps its URL. The minute cleanup removes up to 32 of its notes older than 24 hours and publishes their removals. An oversized pre-upgrade board that goes stale releases up to 32 child rows per cleanup before the parent can expire. Each note snapshot or arrangement handles at most 384 visible notes. An arrangement publishes at most one position patch (under 24 KiB) and one activity entry per scope.

The `/metrics` response exposes `demo_board_capacity_used` and `demo_board_capacity_limit` by `scope` and `resource`. The fleet sample is a total. Board, visitor and network samples report the largest current value for each resource without including identifiers. `demo_board_capacity_rejections_total` counts refusals on the serving replica by scope.

See [board lifecycle](../README.md#board-lifecycle) for expiration and undo.

## Chat

Chat reserves up to eight custom rooms and 64 KiB of retained messages per visitor. Visitors without a session cookie share those limits with other anonymous visitors on the same network. All visitors on one IPv4 address or IPv6 /64 share a ceiling of 16 custom rooms and 256 KiB. The cluster ceilings are 200 custom rooms and 8 MiB.

The network that opens a room keeps its reservation until the lease ends. The sender's network keeps its byte charge until the message is removed. Passive subscriptions refresh a reserved room only for members of its opening network. Accepted posts refresh the room for any sender. Offered rooms and historic rooms without a source stamp can still refresh through any subscriber. Rooms retain up to their newest 100 messages. Messages expire two hours after the last post, including in occupied rooms. Each purge tick visits up to four rooms and removes up to eight messages per room.

See [chat reconciliation](deployment.md#chat-reservations) for inventory and rolling upgrades.

## Notifications

On the notifications demo, `demo_notification_queue_entries` counts indexed
pending slots and `demo_notification_queue_bytes` sums their serialized
payload bytes in Redis. `demo_notification_queue_oldest_overdue_seconds`
reports how far the first pending deadline is past due. Each replica reads
the same queue, so use a single replica or the maximum across replicas for
these gauges. When Redis cannot answer the scrape in 250 ms, the response
omits the three gauges. The rest of the metrics remain available.

## Newsroom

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

## Job receipts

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
