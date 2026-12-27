# Design note — Agents and tools as Wasm modules

**Status:** Implemented (2026-12-12, `feat/wasm-agents`; P1–P4 done; wasm eval arm green on the sub-agent matrix (23/27 live runs, delegate-approval-gate tolerated below class)) · **Related:** `adr/agent-processes.md`,
`adr/agent-boundary.md`, `adr/modular_nine.md`, `adr/capability-grants.md`,
`adr/coded-sub-agents.md`, `spec/contracts/agent-loop.md`, `spec/contracts/plugin.md`
· **Amends:** `[agents] spawn` — wasm is now the only value; the process and goroutine modes were removed (2026-12-14)

**Note — written against the former Go implementation (superseded in part).** This
note describes the wasm design as built in Go. Nine is now a **TypeScript/Node
program** (`package.json`: "daemon/client AI agent system (TypeScript/Node.js
port)", Node ≥ 22, `better-sqlite3`), so the Go specifics below no longer
describe the codebase: the regular-Go/TinyGo compilers, the wasip1/wasip2
toolchain split, the **cgo** wasmtime runner, `go:embed` embedding, the
per-`GOOS/GOARCH` prebuilt runner artifacts, `modernc.org/sqlite`, and §4's
`go_run` tool with its `cmd/gotoolset` plugin —
`adr/agent-db-consolidation.md` §2 makes loops **JavaScript/Javy** (the Go
toolchain is dropped completely, `go_run` with it) and re-specifies the wasm
host on the Node side (§2 of that note). What this note still contributes:
the pure-client invariant (§1), the never-in-the-daemon-process rule, the
single supervised runner topology, the trusted-computing-base note, and the
eval/plugin-tier structure.

**Proposal.** Run agent loops and tool/plugin code as **Wasm modules** — wasip1 core
modules compiled with the **regular Go compiler** (`GOOS=wasip1 GOARCH=wasm go build`),
wasip2 components compiled with **TinyGo** (`tinygo build -target=wasip2`; stock Go has no
wasip2 target; measured 2026-12-12: the spike module instantiates+runs in ~70 ms wasip1 /
~30 ms wasip2 cold under wasmtime on an M-series Mac) — executed by **one wasm-runner
child process** that supports
**both modes** and is **never the daemon process**. The daemon stays native and remains the
single owner of the SQLite store, the LLM queue and the socket surface. Concretely, four
additions:

1. a third `[agents] spawn = "wasm"` mode beside `"process"` and `"goroutine"`;
2. a Wasm artifact tier for plugins, behind the existing dispatcher protocol;
3. the **wasm-runner**: a single local child process the daemon spawns, hosting all module
   instances — wasip1 core modules and wasip2 components alike;
4. a gated `go_run` tool so a model can **write Go code, compile it to Wasm, and run it
   sandboxed** — compilation delegated to an optional **Go toolset MCP plugin**, so the
   toolchain never enters the Nine image.

**Hard rule: the daemon never runs a Wasm runtime in its own process.** All Wasm execution
happens in the one wasm-runner child. The runner embeds wasmtime (via cgo), so the native
runtime is confined to that single artifact: its built binary is **embedded in the `nine`
binary as a data asset (`go:embed`)** and materialized to a temp file (`0700`, removed
on shutdown) when spawned — the
daemon links no Wasm runtime and stays a pure-Go binary. A trap is contained in the runner,
but the memory and CPU burn of a hosted module must not land in the daemon process —
interactive turns share it. There is **one deployment mode**: the daemon always spawns the
runner locally from the embedded binary — a remote or standalone runner is deliberately
not offered.

---

## 1. Why this is viable: the loop is already pure

`adr/agent-processes.md` established the invariant that makes Wasm possible: an agent
child is **only a client of the daemon's surface**. LLM calls go through the daemon-side
queue, tool calls through the dispatcher, state and HITL through the wire protocol, events
to the journal. Even today's in-process mode runs "a pure loop with all state through the
daemon socket." An agent therefore needs no SQLite, no filesystem, no network and no
process spawning of its own — exactly the surface WASI offers (stdio, linear memory, no
sockets, no FS without preopened dirs; the same capabilities as typed imports on wasip2).

Tools fit the same shape: plugins already run as isolated child processes speaking
newline-delimited JSON over a socket (`NINE_PLUGIN_SOCKET`), so a Wasm module can replace
the child process behind the same protocol.

## 2. The shape

The agent module is Nine's own code — `internal/agent` + context builder — compiled to
Wasm as a build artifact (`dist/agent-wasip1.wasm` via `GOOS=wasip1 GOARCH=wasm go build`,
`dist/agent-wasip2.wasm` via TinyGo — both in `make build-wasm`). Storage: the module is
**embedded in the `nine` binary via `go:embed`** (the same mechanism as the runner
binary), so agent-loop Wasm ships with the release and needs no store, registry or
filesystem lookup: the daemon passes the embedded module bytes to the runner over the
transport and the runner instantiates from memory (a temp file is used only for the runner
binary itself). Because the module is embedded, it is always the one built with that
release — no version skew between daemon and agent loop. Model-written `go_run`
artifacts are ephemeral — passed inline over the daemon↔runner transport and never
persisted — and operator-supplied Wasm plugins live in a configured artifact directory
(like `[plugins].user_dir`), addressed by content hash. `[agents] max_memory_mb` maps
from `RLIMIT_AS` on the process to the instance's linear-memory cap (for a wasip2
component, per core module inside the component); the limit semantics are unchanged.

Single topology — one wasm-runner, spawned and supervised by the daemon, hosting every
module instance:

```text
daemon (native pure-Go binary — no Wasm runtime linked in)
  │  spawns the runner from the embedded built binary; transport: local Unix socket,
  │  wire format unchanged
  ▼
wasm-runner (one local child process — the only cgo artifact: embeds wasmtime, hosts
             both wasip1 core modules and wasip2 components)
  │  stdio bridge per instance: each protocol message becomes one line on the module's
  │  stdin, each module stdout line becomes one protocol message
  ▼
agent module (GOOS=wasip1 core module or GOOS=wasip2 component; one wasmtime instance
  └─ per agent) — internal/agent loop + context builder, a client of the daemon only
```

![Proposed Wasm architecture — daemon, wasm-runner and module instances](img/wasm-agents-arch.svg)

Because a module is a pure client of the daemon, the runner moves no authority: tools,
state, HITL and the LLM queue still go through the daemon. The costs are the
daemon↔runner Unix-socket transport and the runner's lifecycle, plus one trust note:
**the runner joins the trusted computing base** — it can drive the daemon as an agent, so
it is protected like the daemon itself. Both wasm modes use the same runner↔module
bridge: the wasip2 build of the loop wraps the identical NDJSON-over-stdio protocol via
`wasi:cli`, so the transport does not differ per mode. Instances within the runner are
isolated by wasmtime (separate linear memories), not by the kernel — acceptable because
the runner is already in the trusted computing base. If the runner dies, in-flight turns
fail exactly as they do when a `spawn = "process"` child is killed (`adr/agent-processes.md`
supervision semantics); the daemon restarts the runner and re-instantiates modules from
the embedded bytes, which are always available.

| Concern | OS process (today) | Wasm module (this proposal) |
|---------|--------------------|------------------------------|
| Isolation | kernel: process, `RLIMIT_AS` (`[agents] max_memory_mb`) | wasmtime instance: capped memory / component sandbox, a trap kills the instance only |
| Transport | Unix socket | daemon↔runner Unix socket, then runner↔module stdio |
| Spawn cost | `exec` + full binary | instantiate a module (cheaper; still one instance per agent) |
| Concurrency | OS threads | single-threaded per instance — fine: one loop per instance, sub-agents spawn via the daemon |
| Observability | stack traces, `ps` | journal over the socket survives; panics become traps |

## 3. wasmtime in the one runner, regular Go compiler

- **wasmtime** is the runtime because it executes **both wasm modes** — wasip1 core modules
  and wasip2 components (verified in the P1 spike: a TinyGo `-target=wasip2` component runs
  under wasmtime). Its Go bindings are cgo, so it is linked into the **runner binary only** —
  the one cgo artifact, built separately and embedded into `nine` as a data asset. The
  daemon and the Nine image stay pure Go (`modernc.org/sqlite` for exactly the same reason:
  nothing native in the binary).
- **WASI 0.3 is not a target yet**: async I/O and threads are still unstable, so the runner
  pins to the stable 0.2 surface. When 0.3 stabilizes, wasmtime adds its host functions to
  the same runner — the single-runner design needs no change, and the per-instance
  single-threaded limit can then be revisited.
- **wazero is not used**: it implements wasip1 only and upstream defers the component model,
  so it cannot host wasip2 artifacts — and one runner, not a shim plus a service, is the
  shape (see §5).
- **Build compilers, per mode**: the regular `go` compiler builds the **wasip1** core
  module (`GOOS=wasip1 GOARCH=wasm go build` — proven in the P1 spike). It has **no wasip2
  target** (the stock toolchain has never shipped one; `GOOS=wasip2` is rejected by
  go1.27.4), so **wasip2 components are built with TinyGo** (`tinygo build -target=wasip2
  -wit-package … -wit-world …`, also proven in the spike; the WIT world lives in
  `cmd/agentwasm/wit/agent.wit`). TinyGo 0.45 bundles Go 1.26, so its builds run against a
  `go.mod` at 1.26 — in production that means the toolset plugin container, not the repo's
  go1.27 directive. TinyGo also builds smaller wasip1 modules (6.4 MB vs 9.1 MB for the
  spike entrypoint), so it stays the candidate for size-sensitive plugin modules too.

## 4. Model-written Go code (`go_run`)

A new sandboxed tool (name TBD, e.g. `go_run`) lets the agent run code it wrote. The flow:

1. the agent writes a Go program;
2. a narrow `compile_go(source) → wasm` tool — served by an optional **Go toolset MCP
   plugin** (`[[mcp.server]]`, the same mechanism as browser automation in
   `docs/browser.md`) — compiles it to Wasm (a wasip1 core module or a wasip2 component)
   in the plugin's own process/container, so the toolchain never enters the Nine image and
   a bursty `go build` cannot starve or reach the daemon (plugin container: own memory
   cap, no network);
3. the daemon hands the Wasm bytes to the **wasm-runner — never the daemon process** —
   which executes them under wasmtime with **no filesystem or network capabilities**
   (optionally a preopened, workspace-scoped directory);
4. stdout/exit status come back as the tool result.

Compilation and execution are deliberately split across two processes: the plugin holds
the toolchain, the runner holds the sandbox. The trust boundary is model → MCP tool →
Wasm bytes → wasmtime sandbox. This is the sanctioned way for a model to run code it wrote —
today a delegation that needs real computation has no safe path (`adr/coded-sub-agents.md`
runs written programs as child processes, which requires the program to be native or a
script with an interpreter present). Gating follows the existing capability-grant pattern
(`adr/capability-grants.md`): off unless granted, like the other sandboxed tiers.

The Wasm artifact crosses the MCP boundary inline (source in, base64 Wasm out — keeps the
plugin stateless; fine at typical module sizes). A workspace-volume handle is the
alternative if modules grow large.

## 5. Alternatives considered

| Alternative | Verdict |
|-------------|---------|
| TinyGo-compiled modules | Deferred: compatibility risk on the agent tree; revisit for size-sensitive plugin modules |
| Per-agent shim child (wazero) plus a separate runner service | Rejected: one runner hosting both wasm modes is simpler to secure, evaluate and deploy, and confines the cgo runtime to a single embedded artifact |
| wazero everywhere (wasip1 only) | Rejected: wazero has no component-model support, so wasip2 artifacts cannot run |
| wazy (pure-Go runtime, both modes) | Evaluated in the P1 spike (2026-12-12): runs our TinyGo wasip1 core module and wasip2 component, zero deps / no cgo — a viable runner that would drop the cgo-artifact constraint. Deferred: younger project, component support less mature than wasmtime's. wasmtime stays the runner |
| `nine wasm-runner` self-exec subcommand (like `nine mcp serve`) | Rejected: it would link wasmtime/cgo into the `nine` binary; the runner stays a separate artifact embedded as data and spawned as a child |
| Status quo (`spawn = "process"`) | Stays the default until the wasm mode passes the same eval gate the process mode passed (adr/agent-processes.md P1/Q2); not replaced by this note |
| `spawn = "goroutine"` | Weakest isolation; remains for in-process debugging |
| Full-runtime Wasm (daemon in Wasm too) | Rejected: WASI has no Unix sockets, modernc SQLite is impractical in Wasm, and subprocess supervision disappears — the daemon stays native |
| Store as a separate process, shared by daemon and runner | Rejected: breaks the single-writer/single-owner invariant (`adr/agent-processes.md` chose "call the daemon that owns the store" deliberately). `modernc.org/sqlite` has no server mode, so a store process means writing a networked DB — the architecture Nine migrated away from (PostgreSQL → single-file SQLite) — and puts a storage RPC on every turn's journal/context path. Sharing stays routed through the daemon's wire protocol: the daemon remains the single store owner |

## 6. Phasing

1. **P1 — spike (done 2026-12-12, `feat/wasm-agents`):** `internal/agent` + context
   builder compile under `GOOS=wasip1 GOARCH=wasm go build` and under TinyGo
   `-target=wasip1`/`-target=wasip2`; the spike entrypoint (`cmd/agentwasm`) runs under
   wasmtime in both modes and under wazy. Remaining P1 item: measure per-RPC overhead of
   the daemon↔runner↔stdio path against `"process"` on the same turns.
2. **P2 — `spawn = "wasm"` (done 2026-12-12):** the wasm-runner (`wasmrunner/`, own
   module, links libwasmtime via the C API; hosts wasip1 `_start` and wasip2
   `wasi:cli/run@0.2.12#run`, bridges daemon-socket↔module stdio over FIFOs), the config
   value + `NINE_AGENTS_SPAWN` override + `NINE_WASM_RUNNER=off` switch, `[agents]
   max_memory_mb` mapped to the instance linear-memory cap (`wasmtime_store_limiter`),
   embedding via the `wasmassets` build tag (`make build-wasmassets`), eval arm
   `NINE_EVAL_AGENTS_SPAWN=wasm`. `docs/` + `spec/contracts/config.md` updated.
3. **P3 — Wasm plugin tier (done 2026-12-12):** manifest `wasm` + `format` fields
   (exactly one of entrypoint/wasm), runner `--listen` mode bridges the plugin socket
   to the module's stdio, `Manager.StartWasm`, `spec/contracts/plugin.md` updated.
4. **P4 — model-written Go (done 2026-12-12):** `cmd/gotoolset` MCP stdio plugin serving
   `compile_go` (source in, base64 wasm out; `go` for wasip1, TinyGo for wasip2), the
   role-gated `go_run` tool, runner `--oneshot` mode for execution with inherited stdio.
   Verified live end-to-end: MCP compile_go → runner oneshot → program stdout.

## 7. Evals and UI coverage

**Evals** (harness: `docs/evals.md`, Track R replay + Track L live). The whole matrix runs in
wasm mode via `NINE_EVAL_AGENTS_SPAWN=wasm`, and per-case via `session.config` `agents.spawn` —
both already honored by the harness. Coverage:

- **Parity gate:** the same case set that passed for `spawn = "process"` must pass with
  `spawn = "wasm"` (the P1/Q2 gate); the wasm arm runs as a matrix arm beside it.
- **Wasm-specific cases:** instantiation latency and per-RPC overhead measured per case against
  the process arm; `agents.max_memory_mb` kills the module instance, never the daemon or
  runner (journal records the failed turn, runner restarts); a trapped module fails its turn
  and the runner survives; wasip1 and wasip2 artifacts pass the same cases.
- **Tool-surface parity:** `tools_all_of`/`tools_none_of` plus `side_effects.journal` over the
  module's own agent id (the harness resolves `"sub"` to the spawned child) prove the full
  dispatcher surface — built-ins, `shell`, `mcp:<name>` tools — is reachable from a module.
- **`go_run` gating:** absent unless granted (`tools_none_of` by default), compile→run happy
  path, and sandbox assertions that the module gets no FS/network beyond the optional preopened
  workspace directory.
- **Wasm plugin tier:** a manifest `wasm` artifact dispatches through the same plugin protocol.

**UI** (`docs/web-ui.md`): a wasm-mode agent is covered by the existing Processes/goals views —
state controls and the live read-only Watch view of the module's turns and tool calls, same as
a process child. The wasm-runner itself appears as a supervised daemon child with
running/failing state (Retry/Stop) and a restart count. The Tools/Plugins roster lists the Wasm
plugin tier beside process plugins, and the read-only config view shows `agents.spawn` as today.

## Limits

- WASI has no Unix sockets, so every cross-boundary call pays a daemon↔runner plus
  stdio/serialization hop; the wire format is unchanged but the transports at the edges
  are new.
- One module instance is single-threaded (until WASI 0.3 async/threads land); a loop that
  needs internal parallelism must fan out through the daemon instead.
- A trapped module leaves no stack trace in the host log — the journal carries the turn,
  not the panic.
- The runner adds a daemon↔runner Unix-socket transport and lifecycle management, and
  joins the trusted computing base — it can drive the daemon as an agent and is protected
  like the daemon. It is also the **only cgo artifact** (wasmtime): its built binary is
  embedded in `nine` as a data asset and spawned as a child, so the daemon links no Wasm
  runtime and the Nine image stays pure Go. Shipping that embedded binary means prebuilt
  runner artifacts for every release GOOS/GOARCH. The runner process itself carries the
  same `RLIMIT_AS`-style caps a process-spawned agent gets today — it hosts many instances
  in one address space.
- The Go toolset plugin container still needs hardening (no network, read-only filesystem,
  memory cap); the sandbox guarantee comes from wasmtime in the runner, not from the plugin.
  Compile latency (seconds) is inherent to the gated tool.
- Nothing here changes the default: `"process"` remains what ships until P2 passes the
  eval gate.
