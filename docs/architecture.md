# How the demo works

## Client and server

SvelteKit renders the first page. The client opens a WebSocket and subscribes to notes, settings and activity. A note edit invokes a live RPC. The server validates the edit, writes it to PostgreSQL and publishes to the board. The client merges that update into a reactive store. Cursor positions travel through Redis pub/sub and render on a Canvas 2D overlay without a database write.

## Identity

A `Secure`, `SameSite=Lax`, `HttpOnly` cookie holds an opaque 128-bit session ID. Visitors see a random color and one of 900 two-word names. Names can coincide. The server uses the visitor ID for ownership. See [session admission](limits.md#session-admission) for cookie expiry and temporary visitors.

## Tech stack

- **Frontend** - SvelteKit, Svelte 5 (runes), Tailwind CSS v4, DaisyUI v5
- **Server** - svelte-adapter-uws (uWebSockets.js)
- **Realtime** - svelte-realtime (RPC + live streams over WebSocket)
- **Extensions** - svelte-adapter-uws-extensions (Redis-backed presence, cursors, pub/sub, rate limiting, circuit breaker)
- **Database** - PostgreSQL, with an in-memory board store for development
- **Cache & pub/sub** - Redis, including in development

## Project structure

```text
migrations/                         - Ordered, checksummed SQL
scripts/                            - Build, migration, deployment and test runners
└── host/                           - Firewall, disk capacity and backup verification
src/
├── app.css                         - Tailwind and DaisyUI setup
├── app.html                        - HTML shell
├── env.js                          - SvelteKit environment variables
├── hooks.server.js                 - Host check, response headers and error handling
├── hooks.ws.js                     - Identity, origin policy and WebSocket lifecycle
├── lib/
│   ├── client/                     - Cursor overlay and deletion undo
│   ├── components/                 - Shared Svelte components
│   ├── configure-app.js            - Realtime client options
│   ├── demo-catalog.js             - Demo navigation and descriptions
│   └── server/
│       ├── db.js                   - PostgreSQL and in-memory board stores
│       ├── gallery-presence.js      - Shared visitor counts and push recipients
│       ├── identity-session.js      - Visitor sessions
│       ├── redis.js                - Presence, cursors, pub/sub and coordinators
│       ├── tasks.js                - Durable job runner
│       └── topics.js               - Realtime topic names
├── live/
│   ├── _purge.js                   - Scheduled demo cleanup
│   ├── boards.js                   - Board list and operations
│   ├── boards/                     - Notes, activity, settings and cursors
│   ├── demos/                      - Demo handlers and shared simulation code
│   ├── gallery.js                  - Presence counts and push recipients
│   └── visitor.js                  - Connected visitor profile
└── routes/
    ├── +layout.server.js           - Session cookie and visitor profile
    ├── +layout.svelte              - Navigation and connection status
    ├── +page.svelte                - Board list and searchable demo catalog
    ├── api/demos/                  - Webhooks and session switches
    ├── api/field-performance/      - Optional measurements and exports
    ├── board/[slug]/               - Sticky notes board
    ├── demos/                      - Demo pages and shared sidebar
    ├── healthz/                    - Process liveness
    ├── readyz/                     - Dependency readiness and drain status
    └── metrics/                    - Prometheus metrics
static/                             - Browser assets
test/
├── e2e/                            - Playwright browser and cluster tests
├── fixtures/                       - Test inputs
├── helpers/                        - Shared test utilities
├── host/                           - Python tests for host operations
├── integration/                    - PostgreSQL integration tests
├── redis/                          - Redis integration tests
└── unit/                           - Node unit tests
```

## Database

The canonical schema is the ordered, checksummed SQL under `migrations/`.
It contains the `board` and `note` application tables, the durable jobs-demo
tables, validation-mirroring constraints, measured query indexes, and the
auto-archive function. `scripts/migrate.mjs` serializes migration runners and
records applied checksums in `schema_migration`.

## Cursor rendering and load tests

The following results are from an earlier single-board run with 1,000 simulated users moving their cursors. Hardware, browser and replica placement affect the results. Treat them as a historical example.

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
- **Bitmap label cache** - user names rendered to offscreen canvases once, then `drawImage()` per frame
- **rAF cursor throttle** - outbound cursor moves coalesced to one per animation frame
- **Per-topic broadcast budget** - each replica sends up to 1,024 movers per board every 8 ms by default (up to 125 ticks per second)
- **RAF event batching** - incoming WebSocket events coalesced into one Svelte store update per frame
- **Bounded publication** - arrangements send changed note IDs, coordinates and stacking order in one patch per replay scope. The board applies patches and edits in stream order.
- **Batch SQL** - arrangement actions update all notes in a single `unnest()` query instead of N+1
- **Direct DOM drag** - note dragging bypasses Svelte reactivity during the drag for smooth touch performance
- **Delayed handoff** - local drag position held for 300ms after release to avoid snap-back jitter

For OS-level tuning (sysctl, ulimits, conntrack), see the [svelte-adapter-uws production docs](https://github.com/lanteanio/svelte-adapter-uws#os-tuning-for-production).
