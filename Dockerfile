# ninev2 — TypeScript/Node.js port of nine. Single-stage build: better-sqlite3
# is a native module, so it is compiled in the same image it runs in.
# Base pinned by digest where the tag is mutable; see the Go repo's Dockerfile
# for the rationale.
FROM node:25-bookworm-slim AS runtime

# build-essential + python3 are needed to compile better-sqlite3 from source;
# ca-certificates for https. They stay in the image to keep the build simple —
# the published Go image drops to a slim runtime, but for ninev2 the node
# runtime itself is the bulk of the image anyway.
# node:25-bookworm-slim is currently cut from an older bookworm snapshot than
# node:24's, so upgrade the base packages before adding ours; the Trivy image
# scan in security.yml fails the build on any CRITICAL/HIGH otherwise.
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
      build-essential python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install dependencies first so this layer caches across source changes.
COPY package.json package-lock.json ./
RUN npm ci

# Source, build config, and the data assets the binary reads at runtime
# (docs/, spec/, skills/, web2/dist resolve via ../../ from src/ and dist/).
COPY tsconfig.json vitest.config.ts ./
COPY scripts/ ./scripts/
COPY src/ ./src/
COPY docs/ ./docs/
COPY spec/ ./spec/
COPY adr/ ./adr/
COPY skills/ ./skills/
COPY web2/ ./web2/
COPY nine.toml ./nine.toml

RUN npm run build

# Build the web2 UI so the container serves it (web2/dist is dockerignored on
# purpose — the image builds its own instead of shipping host build output).
RUN cd web2 && npm ci --no-audit --no-fund && npm run build && rm -rf node_modules

# The runtime only ever launches `node`; npm (and its bundled deps, e.g. the
# tar package) is attack surface it never needs. Drop it from the final image
# — also removes npm's vulnerable bundled node_modules from the Trivy scan.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
      /usr/local/lib/node_modules/corepack /usr/local/bin/corepack

# Container config baked in (mirrors docker/nine.toml of the Go repo): all
# durable state under /data, LLM at the host's Ollama by default.
COPY docker/nine.toml /nine.toml

ENV NINE_CONFIG=/nine.toml \
    NINE_LOG_FILE=off \
    HOME=/data

RUN mkdir -p /data && chown -R node:node /data /app
USER node

VOLUME /data
EXPOSE 8080

# `api serve` starts the daemon on its socket if it is not running (the ported
# ensureDaemon spawns `node dist/cmd/nine/main.js daemon` detached), then
# serves the REST API, WebSocket stream, and the web2 UI on 0.0.0.0:8080.
CMD ["node", "dist/cmd/nine/main.js", "api", "serve", "--host", "0.0.0.0", "--port", "8080"]
