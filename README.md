<p align="center">
  <a href="https://svelte-realtime.dev">
    <img src="https://svelte-realtime.dev/svelte_orange.png" alt="svelte-realtime" width="240" />
  </a>
</p>

<h1 align="center">svelte-realtime-demo</h1>

<p align="center">Collaborative sticky notes and realtime examples for SvelteKit.</p>

<p align="center">
  <a href="https://svelte-realtime-demo.lantean.io/">Open the live demo</a> |
  <a href="https://svelte-realtime.dev/">Read the docs</a> |
  <a href="https://svelte-realtime.dev/tutorial">Try the tutorial</a>
</p>

## Try it

Create a board and open its link in a second tab. Double-click the canvas,
write a note and click outside it. Move the note or point at it to see the
other tab update. Visitors get a random name and color without signing in.

The live boards are public. Use sample text that other visitors can see.

## Run it locally

```bash
git clone --branch dev https://github.com/lanteanio/svelte-realtime-demo.git
cd svelte-realtime-demo
npm ci
```

### Requirements

- Use Bash and Node.js 22.19+ on the 22.x line, 24.x or 26.x.
- The native uWebSockets.js addon supports Windows x64, macOS x64 and arm64,
  and Linux x64 and arm64.
- Linux needs glibc 2.38+ as in Debian 13 or Ubuntu 24.04. Alpine uses
  musl and cannot run the addon.
- Use Docker or provide PostgreSQL (tested on 17) and Redis 7.4+ or
  Valkey 9.0+. Presence needs per-field expiry.
- The [E2E tests](docs/testing.md#e2e-tests) always require Docker.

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

### Migrate and start the app

```bash
npm run migrate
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

## What it demonstrates

| Try this | What to watch for |
| --- | --- |
| [Boards](https://svelte-realtime-demo.lantean.io/) | Note edits, deletion undo, shared settings, live cursors and presence |
| [Chat](https://svelte-realtime-demo.lantean.io/demos/chat) | Room membership, typing and retained messages |
| [Collaborative editor](https://svelte-realtime-demo.lantean.io/demos/collab-editor) | Concurrent changes to the same document |
| [Checkout](https://svelte-realtime-demo.lantean.io/demos/checkout) | What happens when a client retries a purchase |
| [Jobs](https://svelte-realtime-demo.lantean.io/demos/jobs) | Background work, progress and receipts |
| [Ops](https://svelte-realtime-demo.lantean.io/demos/ops) | Live connections, subscriptions and publications |

Browse the [full gallery](docs/gallery.md) or find [browser coverage by feature](FEATURE-QUALITY.md).

## Board lifecycle

Rename a board with **Rename board** or by double-clicking its title.
Press Enter to save. Editing notes, changing settings and arranging a board
reset the one-hour inactivity timer. The worker checks for expiry every minute.
The example board `stress-me-out` keeps its URL.

Undo your own note deletion from the notification or press Ctrl+Z (Cmd+Z on
macOS) outside a text field within 30 seconds. The note returns for everyone.
Recent deletions survive a reload. Undo covers deletion only and there is no redo.

## How it works

SvelteKit renders the first page. The browser then subscribes to board data
over one WebSocket. The server checks edits and stores notes in PostgreSQL.
Redis distributes updates between replicas. Cursors use a separate path that
draws on a canvas, with an 8 ms broadcast interval by default.

## Project layout

- `src/routes/` contains pages and HTTP endpoints.
- `src/live/` contains RPCs, streams and scheduled jobs.
- `src/lib/server/` holds storage and shared server logic.
- `src/hooks.ws.js` connects WebSocket events to the app.
- `migrations/` contains ordered SQL files.
- `test/` contains browser, unit, integration and host tests.

## Tests

Start Docker, install the Playwright browsers and run the local checks.

```bash
npx playwright install --with-deps chromium firefox webkit msedge
npm test
```

See [testing](docs/testing.md) for the PostgreSQL, Redis and multi-replica
suites and how to try locally packed library versions.

## Deploy your own

Read the [upgrade steps](CHANGELOG.md#unreleased) before replacing workers.
Follow the [Compose deployment guide](docs/deployment.md) to set secrets,
configure TLS and start the services on a Linux host.

## Documentation

- [Architecture and source layout](docs/architecture.md)
- [Session, network and storage limits](docs/limits.md)
- [Environment variables](docs/configuration.md)
- [Database migrations](migrations/README.md)
- [Host access, backups, maintenance and metrics](docs/operations.md)
- [Deployment recovery](docs/deployment.md#deployment-recovery)

## Ecosystem

- [svelte-realtime](https://github.com/lanteanio/svelte-realtime) provides RPCs and reactive streams.
- [svelte-adapter-uws](https://github.com/lanteanio/svelte-adapter-uws) serves SvelteKit and WebSockets on uWebSockets.js.
- [svelte-adapter-uws-extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions) connects workers through Redis.
- [svelte-adapter-bunserve](https://github.com/lanteanio/svelte-adapter-bunserve) serves SvelteKit and WebSockets on Bun.serve.
- [svelte-adapter-ws](https://github.com/lanteanio/svelte-adapter-ws) serves SvelteKit and WebSockets on Node.js with ws.

The [Lantean repositories](https://github.com/lanteanio) and `svti.me` runtime
help redirects belong to this ecosystem. This independent project is not
affiliated with the Svelte team.

## License

[MIT](LICENSE)
