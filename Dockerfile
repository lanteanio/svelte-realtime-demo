# --- Build stage ---
# node:22-trixie-slim pinned by digest. Tags are mutable; pinning ensures
# reproducible builds and prevents a surprise base-image swap landing in a
# subsequent rebuild. Bump the digest manually when the operator decides to
# pull in upstream security fixes (the existing `docker compose build` does
# not auto-resolve to newer image versions once pinned).
FROM node:22-trixie-slim@sha256:19e006436508fe491c9f9f0e673b3bf9a68a6946b5d273088c1dc207574ae4ed AS build

RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# vite build + SvelteKit's analyze step imports src/live/demos/news.js at
# module-load time. That file fail-closes on `NODE_ENV=production` when
# DEMO_NEWS_WEBHOOK_SECRET is unset (the legacy static fallback was a
# repo-checked string, so production refuses to start with it). The ARG
# carries the build-stub value from docker-compose.yml so the analyze
# import does not throw; the real runtime value lands via the compose
# `environment:` block and replaces the stub on every fresh container
# start.
ARG DEMO_NEWS_WEBHOOK_SECRET
ENV DEMO_NEWS_WEBHOOK_SECRET=$DEMO_NEWS_WEBHOOK_SECRET
# WebSocket origin policy is adapter configuration, which is serialized into
# the bundle, so a multi-hostname allowlist has to be present at build time
# rather than at container start. Empty means the deployment is reachable
# under one name and the runtime ORIGIN is the pin.
ARG ALLOWED_ORIGINS=
ENV ALLOWED_ORIGINS=$ALLOWED_ORIGINS
RUN npm run build

# --- Production stage ---
# Same digest as the build stage. Bump in lockstep.
FROM node:22-trixie-slim@sha256:19e006436508fe491c9f9f0e673b3bf9a68a6946b5d273088c1dc207574ae4ed

# gosu lets the entrypoint drop from root to the `node` user after the
# cert-copy step. The official node image already ships a `node` UID 1000.
#
# libcap2-bin gives us `setcap`, used below to grant the node binary the
# CAP_NET_BIND_SERVICE file capability so the unprivileged `node` user can
# bind host:443 directly under `network_mode: host`. Both halves are
# required: the compose service adds `cap_add: NET_BIND_SERVICE` so the
# cap is available inside the container's user namespace, and the
# filecaps bit below makes the cap usable by a non-root caller.
RUN apt-get update && apt-get install -y --no-install-recommends gosu libcap2-bin && \
    setcap 'cap_net_bind_service=+ep' "$(readlink -f "$(command -v node)")" && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install ONLY production dependencies in the runtime image. The build stage
# uses devDeps (vite, svelte-check, playwright, etc.) - none of which are
# needed at runtime and all of which inflate the image size + attack surface.
# `npm ci --omit=dev` reads the same package-lock.json so versions are pinned
# identically to the build stage. Slight cost: a second npm install during
# rebuilds; offset by a meaningfully smaller image and zero devDeps shipped.
COPY package.json package-lock.json ./
RUN apt-get update \
	&& apt-get install -y --no-install-recommends git \
	&& npm ci --omit=dev \
	&& npm cache clean --force \
	&& apt-get purge -y --auto-remove git \
	&& rm -rf /var/lib/apt/lists/*

COPY --from=build /app/build ./build
COPY scripts/entrypoint.sh ./
COPY migrations ./migrations/
COPY scripts/container-healthcheck.mjs scripts/deployment-smoke.mjs scripts/migrate.mjs scripts/migration-files.mjs scripts/check-jobs-schema.mjs scripts/reconcile-forget-traces.mjs ./scripts/
# The jobs schema check imports the same comparison the server bundle runs.
COPY src/lib/server/task-schema.js src/lib/server/forget-traces.js src/lib/server/chat-rooms.js src/lib/server/chat-accounting.js ./src/lib/server/
RUN chmod +x entrypoint.sh

# Bind directly on host:443. Host networking (see docker-compose.yml) means
# the app shares the host's net namespace, and the file capability set on
# the node binary above lets the unprivileged `node` user bind below 1024.
ENV PORT=443 \
	LOCAL_HEALTH_SOCKET=/tmp/svelte-realtime-health.sock
EXPOSE 443

# Runs as root initially so entrypoint.sh can copy the letsencrypt privkey
# (mode 0600 root) into a node-readable location, then `exec gosu node` to
# drop privileges before running the app.
ENTRYPOINT ["./entrypoint.sh"]

# The app endpoint is dependency-aware: it returns 200 only after both
# PostgreSQL and Redis answer their bounded probes. The Unix socket is local
# to this container, so one SO_REUSEPORT replica cannot certify a sibling.
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=6 \
	CMD ["node", "scripts/container-healthcheck.mjs"]
