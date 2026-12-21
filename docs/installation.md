# Installation

Three ways to run Nine, in increasing order of effort:

| Path | Needs | For |
|------|-------|-----|
| [Pull the image](docker-image.md) | Docker, an LLM endpoint | Running Nine |
| Build the image from a clone | Docker, the repo | Changing the image, or auditing the build |
| Native build | Node.js 22+, the repo | Developing Nine |

The published image is the shortest path and needs no clone. The package is public, so the
pull needs no credentials:

```bash
docker run -d --name nine \
  -p 127.0.0.1:8080:8080 \
  --add-host host.docker.internal:host-gateway \
  -v nine-data:/data \
  ghcr.io/djordlucas/nine:latest
```

Registries, tags, signature verification and the image's configuration surface
are in [Container image](docker-image.md). The rest of this document covers
building it yourself.

## Prerequisites

| Requirement | Version | Notes |
|-------------|---------|-------|
| Docker | 24+ | Required — runs the whole stack in one container. Only this is needed to run the published image. |
| Node.js | 22+ | For development (build from source; `npm ci` compiles better-sqlite3) |

An LLM provider is also required — see [Configuration](configuration.md) for options.

---

## Deployment (single container)

Nine's durable state is a SQLite file, so the deployment unit is **one
container** running the daemon alone (see
[Single-container Nine](../adr/single-container.md) for the full design). There is no
docker-compose file and no database service to orchestrate; `docker run` is
wrapped in a handful of Makefile targets for the env/volume/flag boilerplate.
Inside the container the daemon opens `/data/nine.db` and reaches the host's LLM
endpoint via `host.docker.internal`.

These targets build the image locally. The same `runtime` stage is what gets
published — `make image` builds it exactly as a release does, and `make
image-test` asserts the same contract CI does before a push.

There is one mode, built from the `Dockerfile` on
`node:24-bookworm-slim` — better-sqlite3 is a native module, so it is compiled
in the same image it runs in. The image ships no browser; an `npx`-launched MCP
server (e.g. a browser) can be tried out with a Node toolchain of your own (see
[Browser Automation](browser.md#6-docker)).

### Production mode

The built runtime image (immutable; no toolchain or source):

```bash
make up               # then open http://localhost:8080 for the web UI
```

### Development loop (native)

The TypeScript port's development loop is native, not containerized: `npm run dev`
recompiles on every source change (tsc `--watch`), and the daemon restarts are
whatever you make them (the daemon auto-starts on first CLI use). There is no
hot-reload container in this port.

### Inspecting the database

The database is a plain SQLite file, so any SQLite client reads it. Under WAL a
reader never blocks the daemon:

```bash
docker exec -it nine sh -c 'sqlite3 /data/nine.db ".tables"'
```

### Volume layout

The `nine` binary (with built-in skills embedded, and serving the built-in
plugins) is immutable image content — it is **not** stored in a volume. Each mode has **one** named volume for mutable state:

- `nine-data` / `nine-dev-data` — mounted at `/data`, holding both `nine.db`
  (conversations, goals, KV, skills, vectors, and the session event journal) and
  the file tools' workspace at `/data/workspace`

> Backing up the database means copying `nine.db` **and** its `-wal` and `-shm`
> sidecars together, or running `VACUUM INTO` to produce a single consistent file.

On first boot the `nine` service's run script creates `/data/workspace` and the
daemon seeds the built-in skills (embedded in the binary) into the database; this
runs every boot, so editing a skill file and rebuilding updates it, while
agent-authored skills are left untouched. Rebuilding the image picks up code
changes without touching the volumes.

### Stop

```bash
make down
```

This removes the container but **keeps the named volumes**, so the next
`make up` comes back up with all state intact.

### Completely remove Nine

To tear everything down — the container, **all data volumes**, and the locally
built images:

```bash
make down
docker volume rm nine-data
docker image rm nine
```

This is destructive and irreversible: the database and workspace are wiped.

---

## Development (build from source)

For working on Nine itself, build and run the binary natively. Deployment is a
single container (above); this section is about compiling, running, and testing
the code from a checkout. For a containerized development loop instead, use
[hot-reload mode](#hot-reload-mode).

### 1. Clone and build

```bash
git clone https://github.com/djordlucas/nine
cd nine
npm ci

# Compile to dist/ (and copy the runtime assets: docs/, spec/, skills/, web2/dist)
make all
```

The build produces **one tree**, `dist/` — the CLI, the daemon, the API server
with its web UI, and the `shell` plugin, run as `node dist/cmd/nine/main.js`
(`npm run nine -- …` from the repo). The daemon starts a plugin as a
`nine mcp serve <name>` child process, so it keeps its own process, socket, and
crash isolation while needing no build step of its own. Files, HTTP and the
clock are built-in tools carried in-process rather than plugins, and need no
subprocess at all.

A capability Nine does not implement itself arrives as an `[[mcp.server]]`
rather than something to build (see [Browser Automation](browser.md)).

### 2. Config

The repo's `nine.toml` is the only config file, and it is written for exactly this
layout — a local `mlx_lm.server` and plugins in `./dist/bin`. Running from the project
root needs no edits; the database is created on first run at `~/.nine/nine.db`.

To use it from anywhere, copy it to the global location and make the paths absolute:

```bash
mkdir -p ~/.nine
cp nine.toml ~/.nine/nine.toml
```

Nine searches `$NINE_CONFIG`, then `./nine.toml`, then `/nine.toml`, then
`~/.nine/nine.toml`. See [Configuration](configuration.md) for all options.

### 3. Serve a model and run

```bash
python -m mlx_lm.server --model mlx-community/Qwen3.5-4B-4bit
npm run nine -- "Hello"
```

The daemon starts automatically and stays running in the background.

MLX (`mlx_lm.server`, Apple silicon) is the default backend and the one Nine is
developed against; `ollama` is the other local backend and `mistral` a hosted,
OpenAI-compatible endpoint ([configuration.md](configuration.md#llm-providers)).
On a local model, pick one that can actually drive the agent loop:
[Model compatibility](model-compatibility.md) records which models have been run
and how they did.

---

## Makefile targets

**Build & test**

| Target | Description |
|--------|-------------|
| `make build` | Compile to `dist/` via `npm run build` (which also serves the `shell` plugin) |
| `make all` | Same as `make build` |
| `make test` | Run all tests (`npm test` — vitest). The live-model tests skip unless `NINE_LIVE_MODEL` names an Ollama tag (e.g. `NINE_LIVE_MODEL=qwen3.5:4b make test`) |
| `make test-v` | Run tests with verbose output |
| `make typecheck` | `tsc --noEmit` over the whole tree |
| `make eval` | Run the deterministic eval suite (`npm run eval`) |
| `make eval-replay` | The replay-track eval tests alone |
| `make webui` | Build the web UI (`web2/`) |
| `make webui-test` | Run the web UI's own tests |
| `make webui-check` | Rebuild the web UI and fail if the committed `web2/dist` drifted |

**Deploy (single container)**

| Target | Description |
|--------|-------------|
| `make up` | Build + run the production container |
| `make down` | Remove the container, keeping all data volumes |
| `make image` | Build the runtime image exactly as a release does |

The rest of the Makefile is documented where its subject is: `image` in
[Container image](docker-image.md) and `eval` / `eval-replay` in
[Evals](evals.md).

---

## Verifying the installation

**Deployed in a container** — open `http://localhost:8080` for the web UI, or
check status from a shell in the container:

```bash
docker exec -it nine node dist/cmd/nine/main.js status
```

**Native build** — the daemon auto-starts on first use:

```bash
npm run nine -- status
npm run nine -- "What tools do you have available?"
```

Expected output from `nine status`:

```
Uptime:   2m34s
LLM queue: 0 inflight, 0 waiting  (max 1 concurrent)
Agents:   1 active
Plugins:  mcp, shell
```

## Limits

| Limit | Detail |
|-------|--------|
| One container, one host | The deployment unit is a single container holding the daemon and its SQLite file. There is no multi-node story and no second service to orchestrate. |
| Config changes need a restart | Nine cannot rewrite `nine.toml` at runtime. Edit the file and restart the daemon. |
| Environment overrides are a fixed set | Only the documented `NINE_*` variables override the file. |
| No browser in the image | The runtime image carries no browser; an `npx` MCP server needs a Node toolchain of your own. |
| Published image runs unprivileged | The daemon and API run as uid 1000, so the agent cannot install packages or write outside `/data` inside the container. Derive an image to add anything. |
| `docker exec` lands as root | Pass `-u nine` for anything touching `/data`, or a root-owned file appears in the volume. |
