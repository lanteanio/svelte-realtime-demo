# Demo gallery

See [demo routes and behavior](../FEATURE-QUALITY.md) for what each page demonstrates and where its browser coverage lives.

Open any of the following routes under `/demos/`. The [live gallery](https://svelte-realtime-demo.lantean.io/) links to the examples.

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

## Shared and tenant data

Visitors with a tenant selected share the public boards, todos, phases feed,
feature flags, auctions, flash sales, effect feeds, job status, scheduled
notifications and activity, chat messages, uploads, pressure ticks and shed log,
audit logs, newsroom stories, and webhook delivery history. Tenant chaos ticks
stay scoped to the active session's tenant, and tenant privacy submissions feed
the shared round. The scratchpad and alarms keep their own state per tenant.

## Control updates

News and Top-K controls pair each Redis write with an atomic revision. Their
pages ignore older stream revisions and reconcile notifications with serialized
snapshot RPCs. A cold load or reconnect makes one snapshot read per control:
two for Top-K, one for News. Returning by client-side navigation within the ten-minute
stream resume window makes two snapshot reads per control, for the retained value and then
the resumed snapshot: four reads for Top-K, two for News. Each notification burst
also reads the notified control; a notification during a read triggers another
read after it finishes. This recovers writes hidden by browser frame batching
and rebases the page's revision baseline after Redis resets, without reloading.

See [resource limits](limits.md) for storage, session and network allowances.
