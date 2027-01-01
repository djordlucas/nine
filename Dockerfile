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
      build-essential python3 ca-certificates curl \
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
COPY loops/ ./loops/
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

# The Javy toolchain (loop JS -> wasm), pinned by release and sha256 per arch.
# The daemon compiles loop sources daemon-side through it (NINE_JAVY_BIN);
# wasip2 agent components run through @bytecodealliance/jco (an npm dep, so
# `node node_modules/@bytecodealliance/jco/dist/jco.js run …` needs no npx).
ARG TARGETARCH
ARG JAVY_VERSION=9.1.0
RUN set -eu; \
    case "$TARGETARCH" in \
      arm64) asset=javy-arm-linux-v${JAVY_VERSION}.gz; sha=826962f0e82354cf97d6e928ea36777872bbae76c626e326948e0367c4b55cb5 ;; \
      amd64) asset=javy-x86_64-linux-v${JAVY_VERSION}.gz; sha=a68b122d48eb3dfc1b801d4e14c39271fde3638243d3272d206e376ac9189e39 ;; \
      *) echo "unsupported arch $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/javy.gz "https://github.com/bytecodealliance/javy/releases/download/v${JAVY_VERSION}/${asset}"; \
    echo "${sha}  /tmp/javy.gz" | sha256sum -c -; \
    gunzip -c /tmp/javy.gz > /usr/local/bin/javy && chmod 0755 /usr/local/bin/javy && rm /tmp/javy.gz; \
    /usr/local/bin/javy --version

ENV NINE_CONFIG=/nine.toml \
    NINE_LOG_FILE=off \
    NINE_JAVY_BIN=/usr/local/bin/javy \
    HOME=/data

# /data/workspace is created in the image (as in the Go build) so a fresh
# named /data volume inherits it: the workspace backend's realpath on the
# configured root fails with ENOENT otherwise.
RUN mkdir -p /data/workspace && chown -R node:node /data /app
USER node

VOLUME /data
EXPOSE 8080

# `api serve` starts the daemon on its socket if it is not running (the ported
# ensureDaemon spawns `node dist/cmd/nine/main.js daemon` detached), then
# serves the REST API, WebSocket stream, and the web2 UI on 0.0.0.0:8080.
CMD ["node", "dist/cmd/nine/main.js", "api", "serve", "--host", "0.0.0.0", "--port", "8080"]
