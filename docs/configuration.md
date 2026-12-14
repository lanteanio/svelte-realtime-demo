# Configuration

## Environment variables

Use [dev.env.example](../dev.env.example) for a local server and
[.env.example](../.env.example) for [Compose](deployment.md#deploy-with-docker-compose).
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
| `METRICS_SCRAPE_TOKEN` | Unset | Constant-time `X-Scrape-Token` secret for `/metrics` and enabled field exports. Required in production unless `METRICS_ALLOW_UNAUTHENTICATED=1`. |
| `ADMIN_TOKEN` | Unset | Bearer token for the [admin plane](operations.md#admin-plane-and-probes). Unset denies all admin requests. |
| `FIELD_PERFORMANCE_COLLECTION` | Off | Use `1` for [isolated tests](operations.md#field-performance-collection-and-exports) only. Aggregate buckets expire after 32 days. |
| `ALLOWED_ORIGINS` | Unset | Comma-separated full origins for multiple names, including the primary origin. Rebuild the app for WebSocket policy changes. For HTTP Host checks also supply the list at runtime. Compose passes it only as a build argument. |
| `WS_ALLOW_ORIGINLESS` | Unset | Set to `1` only for clients that need WebSocket access without an Origin header. |
| `WS_DEBUG` | `0` | Set to `1` briefly to log refusals, opens, closes, subscriptions and every publish. Refusal logs can include client addresses. |

### Deployment and operations

After verification `deploy.sh` records the revision tag and replica count
in a regular project `.env`. With a symlink, custom environment files or
disabled file loading, save and reuse the printed exports instead. Set
`DEPLOY_BASE_URL` explicitly when the hostname comes from a custom file.

| Variable | Default | Use |
|---|---|---|
| `APP_IMAGE` | `svelte-realtime-demo-app:local` | Compose image for app and migrator. |
| `APP_REPLICAS` | `4` | Positive app process count. Run `APP_REPLICAS=6 ./scripts/deploy.sh` to deploy six. |
| `COMPOSE_ENV_FILES` | Unset | Comma-separated list of custom Compose environment files. Export in the deployment shell. |
| `COMPOSE_DISABLE_ENV_FILE` | `0` | Export `1` to disable automatic loading of the default `.env` file. |
| `DEPLOY_TIMEOUT_SECONDS` | `180` | Shell setting for replica health and rollback waits. |
| `DEPLOY_BASE_URL` | `https://<DOMAIN>` | Shell setting for the external HTTP and WebSocket smoke checks. |
| `DEPLOY_SMOKE_TIMEOUT_MS` | `10000` | One deadline for the host Node smoke check, including the page and WebSocket upgrade. Rollback retries refused connections while the app starts. |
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
