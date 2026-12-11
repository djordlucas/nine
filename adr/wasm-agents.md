# Design note — Agents and tools as Wasm modules

**Status:** Proposed (2026-12-10) · **Related:** `adr/agent-processes.md`,
`adr/agent-boundary.md`, `adr/modular_nine.md`, `adr/capability-grants.md`,
`adr/coded-sub-agents.md`, `spec/contracts/agent-loop.md`, `spec/contracts/plugin.md`
· **Amends:** nothing yet — `[agents] spawn` gains a third value when this ships

**Proposal.** Run agent loops and tool/plugin code as **Wasm modules** — compiled with the
**regular Go compiler** (`GOOS=wasip1 GOARCH=wasm go build`), executed by **wazero** in a
native host that is **never the daemon process**. The daemon stays native and remains the
single owner of the SQLite store, the LLM queue and the socket surface. Concretely, four
additions:

1. a third `[agents] spawn = "wasm"` mode beside `"process"` and `"goroutine"`;
2. a Wasm artifact tier for plugins, behind the existing dispatcher protocol;
3. a standalone **wasm-runner** service the daemon dials, hosting many module instances
   (optional topology; may live in its own container or on another host — the default is a
   per-agent shim the daemon spawns);
4. a gated `go_run` tool so a model can **write Go code, compile it to Wasm, and run it
   sandboxed** — compilation delegated to an optional **Go toolset MCP plugin**, so the
   toolchain never enters the Nine image.

**Hard rule: the daemon never embeds wazero.** Wasm execution happens only in a shim child
or the runner service. A wazero trap is contained, but the memory and CPU burn of a
hosted module must not land in the daemon process — interactive turns share it.

---

## 1. Why this is viable: the loop is already pure

`adr/agent-processes.md` established the invariant that makes Wasm possible: an agent
child is **only a client of the daemon's surface**. LLM calls go through the daemon-side
queue, tool calls through the dispatcher, state and HITL through the wire protocol, events
to the journal. Even today's in-process mode runs "a pure loop with all state through the
daemon socket." An agent therefore needs no SQLite, no filesystem, no network and no
process spawning of its own — exactly the surface wasip1 offers (stdio, linear memory, no
sockets, no FS without preopened dirs).

Tools fit the same shape: plugins already run as isolated child processes speaking
newline-delimited JSON over a socket (`NINE_PLUGIN_SOCKET`), so a Wasm module can replace
the child process behind the same protocol.

## 2. The shape

The agent module is Nine's own code — `internal/agent` + context builder — compiled to
Wasm as a build artifact (`dist/agent.wasm`, produced by `GOOS=wasip1 GOARCH=wasm go
build` in `make build`), loaded by the host. `[agents] max_memory_mb` maps from
`RLIMIT_AS` on the process to the wazero instance's linear-memory cap; the limit semantics
are unchanged.

Default topology — a shim per agent, spawned and supervised by the daemon:

```text
daemon (native Go binary — no wazero inside)
  │  Unix socket, internal/protocol NDJSON          — unchanged wire format
  ▼
agent shim (thin native host, one per agent, daemon-spawned)
  │  bridges the daemon's NDJSON socket to the module's stdio:
  │  each protocol message becomes one line on the module's stdin,
  │  each module stdout line becomes one protocol message
  ▼
agent module (GOOS=wasip1 wasm, wazero instance)
  └── internal/agent loop + context builder, talking to the daemon as its only client
```

Optional topology — a standalone runner service the daemon dials, hosting many instances:

```text
daemon ──dial──▶ wasm-runner (own process/container, possibly another host)
                    │  wazero pool: one module instance per agent
                    └─ each module is still only a client of the daemon's surface
```

Because a module is a pure client of the daemon, moving execution to the runner moves no
authority: tools, state, HITL and the LLM queue still go through the daemon. The costs are
a new daemon↔runner transport (shared Unix socket via volume, or authenticated HTTP), the
runner's lifecycle, and one trust note: **the runner joins the trusted computing base** —
it can drive the daemon as an agent, so it is protected like the daemon itself.

| Concern | OS process (today) | Wasm module (this proposal) |
|---------|--------------------|------------------------------|
| Isolation | kernel: process, `RLIMIT_AS` (`[agents] max_memory_mb`) | wazero instance: capped linear memory, trap kills the instance only |
| Transport | Unix socket | socket ↔ stdio bridge in the host shim |
| Spawn cost | `exec` + full binary | instantiate a module (cheaper; still one instance per agent) |
| Concurrency | OS threads | single-threaded per instance — fine: one loop per instance, sub-agents spawn via the daemon |
| Observability | stack traces, `ps` | journal over the socket survives; panics become traps |

## 3. wazero and the regular Go compiler

- **wazero** is pure Go with no cgo, matching the project's existing stance
  (`modernc.org/sqlite` for exactly the same reason: nothing native in the binary). It
  embeds into the host shim with no external runtime dependency and supports wasip1.
- **Regular `go` compiler over TinyGo**: the agent package tree (`internal/agent`, the
  context builder, the protocol types) is large and reflect/`encoding/json`-heavy;
  TinyGo compatibility there is a risk to verify, not assume. Module size matters less
  here than in a browser, because modules execute on the host. TinyGo stays on the table
  later for plugin modules where binary size is user-visible.

## 4. Model-written Go code (`go_run`)

A new sandboxed tool (name TBD, e.g. `go_run`) lets the agent run code it wrote. The flow:

1. the agent writes a Go program;
2. a narrow `compile_go(source) → wasm` tool — served by an optional **Go toolset MCP
   plugin** (`[[mcp.server]]`, the same mechanism as browser automation in
   `docs/browser.md`) — compiles it to wasip1 Wasm in the plugin's own process/container,
   so the toolchain never enters the Nine image and a bursty `go build` cannot starve or
   reach the daemon (plugin container: own memory cap, no network);
3. the daemon hands the Wasm bytes to the **wasm-runner (or a shim) — never the daemon
   process** — which executes them under wazero with **no filesystem or network
   capabilities** (optionally a preopened, workspace-scoped directory);
4. stdout/exit status come back as the tool result.

Compilation and execution are deliberately split across two processes: the plugin holds
the toolchain, the runner holds the sandbox. The trust boundary is model → MCP tool →
Wasm bytes → wazero sandbox. This is the sanctioned way for a model to run code it wrote —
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
| Status quo (`spawn = "process"`) | Stays the default until the wasm mode passes the same eval gate the process mode passed (adr/agent-processes.md P1/Q2); not replaced by this note |
| `spawn = "goroutine"` | Weakest isolation; remains for in-process debugging |
| Full-runtime Wasm (daemon in Wasm too) | Rejected: wasip1 has no Unix sockets, modernc SQLite is impractical in Wasm, and subprocess supervision disappears — the daemon stays native |
| Store as a separate process, shared by daemon and runners | Rejected: breaks the single-writer/single-owner invariant (`adr/agent-processes.md` chose "call the daemon that owns the store" deliberately). `modernc.org/sqlite` has no server mode, so a store process means writing a networked DB — the architecture Nine migrated away from (PostgreSQL → single-file SQLite) — and puts a storage RPC on every turn's journal/context path. Sharing stays routed through the daemon's wire protocol: the daemon remains the single store owner and, for remote runners, the store gateway |

## 6. Phasing

1. **P1 — spike:** prove `internal/agent` + context builder compile under
   `GOOS=wasip1 GOARCH=wasm go build` and run under wazero (known risk: reflect-heavy
   deps in the tree); measure module size and the per-RPC overhead of the
   socket↔stdio bridge against `"process"` on the same turns.
2. **P2 — `spawn = "wasm"`:** host shim, the config value and its env override, parity
   with `"process"` in the eval harness (the P1/Q2 gate from `adr/agent-processes.md`);
   `docs/` + `spec/contracts/config.md` updated when it ships (spawn mode is a config
   contract).
3. **P3 — Wasm plugin tier + standalone runner:** plugin manifest gains a `wasm` artifact
   type, and the shim generalizes into a dialable `nine wasm-runner` service for operators
   who want agents off the daemon host (own container/host, own limits).
4. **P4 — model-written Go:** the Go toolset MCP plugin (separate hardened container) plus
   the gated `go_run` tool; execution happens in the runner or a shim, never in the
   daemon process.

## Limits

- wasip1 has no Unix sockets, so every cross-boundary call pays a stdio/serialization hop;
  the wire format is unchanged but the transport at the edge is new.
- One module instance is single-threaded; a loop that needs internal parallelism must fan
  out through the daemon instead.
- A trapped module leaves no stack trace in the host log — the journal carries the turn,
  not the panic.
- The standalone runner adds a daemon↔runner transport (shared Unix socket or
  authenticated HTTP), lifecycle management, and joins the trusted computing base — it can
  drive the daemon as an agent and is protected like the daemon.
- The Go toolset plugin container still needs hardening (no network, read-only filesystem,
  memory cap); the sandbox guarantee comes from wazero in the runner, not from the plugin.
  Compile latency (seconds) is inherent to the gated tool.
- Nothing here changes the default: `"process"` remains what ships until P2 passes the
  eval gate.
