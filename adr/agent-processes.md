# Design note — Agents as OS processes

**Status:** Proposed · **Related:** `adr/agent-boundary.md`, `adr/orchestrator-board.md`,
`adr/process-sessions.md`, `adr/modular_nine.md`, `adr/plugin-http-transport-design.md`,
`docs/glossary.md` · **Amends:** nothing in default behavior until a phase ships — see §7

**Proposal.** Run sub-agent loops as child **OS processes** of the `nine` binary instead of
goroutines inside the daemon — with the daemon remaining the **single owner of the SQLite
store**: the child never opens the database, and reaches shared tooling (memory, journal,
board, notifications, approvals) through the daemon's existing tool surface — the
Unix-socket wire protocol for first-party children, MCP (`/api/v1/mcp`, `nine mcp export`)
or the REST API for anything external. One process therefore holds one writer, and the
in-memory machinery (event sink, HITL gate, LLM queue, progress fan-out) stays in one place.
This also matches the repo's decided rule that MCP is the only cross-process tool protocol
(`adr/modular_nine.md`). The same spawn-plus-socket pattern is the template for splitting
further components out of the daemon later (§7, P4).

---

## 1. Problem

Sub-agents are goroutines in the daemon process:

- `RunSubAgentSync` (`internal/runtime/subagent.go:18`) runs the child `agent.Loop` on an
  `AgentWorker` in-process; `SpawnSubAgent` (`subagent.go:46`) is the detached variant.
  The `run_agent` / `run_agents` handlers reach them through `run` / `spawnOne`
  (`internal/runtime/builder.go:952,1004`), fanning out with goroutines at
  `builder.go:1030`.
- The child shares everything by pointer: the `AgentStores` handles, the `EventSink`, the
  board, the notification store, the HITL gate, the LLM queue. That is why spawning is
  cheap — and why there is no isolation: one child's panic, OOM or runaway loop is the
  daemon's panic, OOM or runaway loop.
- There is no place to hang per-agent resource limits (memory, CPU, child count) that the
  kernel enforces.

The moment a child is a separate process, "shared by pointer" stops: an `exec`'d child
inherits nothing but the filesystem and open file descriptors. The design question is how
the child reaches shared state — open the same SQLite files again (a second DB owner), or
call the daemon that owns them.

## 2. Why processes are feasible now

The daemon already exposes everything a child needs over process boundaries:

| Piece | Where it already exists |
|---|---|
| Tool calls over a socket | The daemon's wire protocol has `list_tools` / `call_tool` (`internal/runtime/handlers.go:766`); the API process dials the daemon socket per operation the same way (`cmd/nine/api.go`), and `/api/v1/mcp` proxies `tools/call` through that client (`internal/api/handlers_mcp.go:44`) |
| MCP export | `/api/v1/mcp` serves the daemon's whole tool roster as MCP streamable HTTP, built-ins advertised under the `core` plugin; `nine mcp export` is the CLI direction (`adr/modular_nine.md` §6 P6, shipped) |
| REST | Memory read/write already has REST endpoints (`/memory`, `/memory/value` in `internal/api/openapi.yaml:178-313`), alongside board, journal, goals and processes |
| Spawning and supervising a child | `exec.Command` + per-child Unix socket for plugins (`internal/plugin/manager.go:477-485`); `procWatch`, `waitForSocket`, SIGTERM-then-SIGKILL `stopGrace`, `allocSocketPath` (`internal/plugin/process.go`, `manager.go:601`) |
| The binary as its own child | Hidden self-subcommands dispatched before any startup: `nine mcp serve` (`cmd/nine/main.go:27`) and `nine api serve`, a separate process speaking the NDJSON wire protocol to the daemon (`cmd/nine/main.go:33`) |
| Wire messages | `internal/protocol` (newline-delimited JSON `Msg` with constructors) |

So the child routes its **core-intercepted tools** (`memory_*`, `board_*`, `notify_user`,
`goal_*`, journal writes — the `InterceptedDefs` set, `adr/modular_nine.md`) to the daemon
exactly as an MCP client would, and keeps only genuinely process-local tools (shell, files,
HTTP) to itself. Note the boundary this does *not* cross: `adr/tool-facilities.md` §7
rejected "MCP reach" for **sandboxed model-authored tools**; an `agent-worker` child is a
first-party component of the daemon, trusted like the `nine api serve` process — a
different question with a different answer.

## 3. Decision: the shape

```
daemon process — single owner of the SQLite store
├── AgentWorker (conversation turn)
│     run_agent(task, role, wait)
│       └── exec ──▶ nine agent-worker   (child process)
│                        ├── local: the loop, the provider, shell/files/http tools, the workspace
│                        ├── core tools (memory_*, board_*, notify_user, journal)
│                        │      → call_tool over the daemon Unix socket (MCP/REST for external children)
│                        └── progress events → daemon socket → the session's live stream
│       parent maps the final message + exit status → done / failed / timed_out
└── plugin processes (existing: exec + Unix socket + NDJSON, same supervision helpers)
```

- **Child entrypoint.** A hidden `nine agent-worker` subcommand dispatched in
  `cmd/nine/main.go` next to `mcp serve`, taking the config path, the daemon socket path,
  the agent ID, the role and a task-socket path via argv/env — **no store path**. It loads
  the config, builds its loop with a dispatcher whose core handlers are wire/MCP client
  calls to the daemon, runs one turn, and streams events until the final answer.
- **Spawn helper.** Lift `procWatch` / `waitForSocket` / `allocSocketPath` / `stopGrace` out
  of `internal/plugin` into a shared package (they are already process-generic) and have
  both the plugin manager and the agent spawner use it.
- **Call sites.** `run` in `builder.go:952` spawns a child instead of calling
  `RunSubAgentSync`; `run_agents` (`builder.go:1030`) becomes process fan-out — real
  parallelism rather than scheduler parallelism. The detached `wait=false` path
  (`builder.go:1020`, `context.WithoutCancel`) simply does not wait: the board task and the
  notification are durable store rows the child completes through the daemon, so delivery
  needs no in-process handle.
- **Wire.** Reuse `protocol.Msg` on the child socket: the parent sends the task as one
  message; the child streams tool/thinking progress events (the same events the in-process
  `subProgress` closure forwards at `builder.go:959`); one final message carries the answer
  or error. Incompatible additions bump `plugin.ProtocolVersion` per the wire-contract rule
  in `AGENT.md`.

## 4. What crosses the boundary — and what does not

| State | Owner | How the child reaches it |
|---|---|---|
| Memory, journal/events, board, notifications, skills, grants, HITL pending rows — all store-backed | The daemon, single DB owner | Core tool calls over the daemon socket / MCP / REST |
| Progress stream | The daemon's subscriber fan-out | Child → daemon socket, fanned out to the watching session |
| HITL approval gate | The daemon; owned by the session a human watches (`gateCtx`/`subGate`, `builder.go:1082`) | The child raises approvals through the same approval tools, now executed daemon-side — identical to a sub-agent today |
| LLM queue (concurrency slots, rate-limit waits) | Per process — `llm.Queue` is in-memory (`internal/llm/queue.go:47`) | The child runs its own queue — open question Q1 |
| The loop itself, the workspace files | The child | Local; the workspace is the shared filesystem, as today |

Because the child never opens the store, nothing in §4 of the previous draft needs proxying:
there is no second `AgentStores`, no diverging LRU cache, no split event sink.

## 5. Lifecycle and cancellation

- **Turn cancel** → SIGTERM to the child, `stopGrace` (2 s) then SIGKILL — the
  `plugin/process.go` pattern, reused.
- **Detached runs** (`wait=false`) outlive the turn and the spawning conversation; they are
  reaped at daemon shutdown, not before.
- **Daemon shutdown** → a pid registry (a table in the registry DB, or pidfiles under the
  store dir) written at spawn, swept at boot so a crashed daemon's orphans are killed. The
  child depends on the daemon socket, so a daemon exit also strands children — the sweep
  covers both. `internal/runtime/session_delete.go:32` already treats cross-process
  children as best-effort; the same applies here.
- **Child crash mid-run** → the board task is failed (`bc.Fail`, `builder.go:984`) and the
  parent's `run_agent` returns an error; the daemon never sees it.

## 6. Config and credentials

The child receives **paths, not secrets and not the store**: config path and daemon socket
path. It re-reads `nine.toml` itself, so credentials stay in the file with its existing
permissions. Nothing secret goes into argv (visible in `ps`). The Unix-socket peer is
trusted by file permissions — the same trust the `nine api serve` process already runs
under.

## 7. Phasing

| Phase | Work | Default behavior |
|---|---|---|
| P1 | Shared process-supervision package; `nine agent-worker` child whose core tools call the daemon over its socket; swap `run` / `spawnOne` behind `[agents] spawn = "goroutine" \| "process"` | `"goroutine"` — unchanged |
| P2 | MCP/REST parity for children: the same core tools over `/api/v1/mcp`, so a non-Go child (an external agent, `adr/agent-boundary.md`) can also drive the runtime | unchanged |
| P3 | Detached board workers (`wait=false`, board-claimed tasks) as long-lived child processes | unchanged |
| P4 | Split more things, each as a child that calls the daemon's tool surface instead of opening the store: standing-agent supervisor, embedder/indexer, MCP bridge | unchanged |

Tests: the sub-agent tests in `internal/runtime/protocol_test.go` run in-process loops;
P1 adds a harness flag to run them against the process path, using `internal/replay` to
record and replay child traffic.

## 8. Alternatives considered

| Alternative | Why not |
|---|---|
| Children open the store directly (WAL multi-process) | Two owners of one SQLite file: writers serialize on the database lock, `SQLITE_BUSY` appears under load despite `busy_timeout`, and every in-memory structure (event sink, gate, queue, store LRU cache) silently diverges between processes. WAL makes this *safe*, not *coherent* — kept only as a fallback for a read-only path if an RPC ever proves too slow |
| Keep goroutines | No isolation, no kernel-enforced caps; the problem in §1 stands |
| Sandboxed in-process execution (wasm) | No fs/network; plugins are already processes, so a second sandbox runtime buys nothing |
| One daemon per agent | Store contention across daemons and API fan-out for a single-instance tool; the registry/board model assumes one daemon |

## 9. Open questions

- **Q1 — LLM queue.** `llm.Queue` is in-memory and per-process, so a child gets its own
  concurrency slots and its own rate-limit retry waits; daemon-wide throttling would not
  apply. Options: leave per-process, move rate limiting into the store, or proxy LLM calls
  through the daemon over the socket the child already has. Decided at P1.
- **Q2 — cost.** Two costs per run now: process spawn + socket handshake, and one RPC per
  store operation. Mitigations: Unix socket rather than HTTP for first-party children,
  batched journal writes (the `eventsink` already coalesces), few memory reads per turn.
  Measured at P1.
- **Q3 — concurrency cap.** `run_agents` with N tasks spawns N processes; the over-cap
  pattern from `internal/runtime/jobs.go:115` (reject or queue beyond a limit) applies.
- **Q4 — mixed-version children.** A `nine agent-worker` child is the same binary as the
  daemon (spawned from `os.Executable`), so versions cannot diverge within an install.

## Limits

| Limit | Detail |
|---|---|
| Proposed, not built | Nothing here changes default behavior; `[agents] spawn` defaults to `"goroutine"` in every phase until flipped |
| RPC per store operation | Every memory/journal/board access by a child is a socket round-trip until Q2 is measured; the event sink's batching is the main mitigation |
| Per-process LLM queue | Until Q1 is resolved, child processes do not share the daemon's concurrency slots or rate-limit waits |
| Daemon is the single point for shared state | Store access, progress and approvals all route through the daemon process; a daemon exit strands children (the boot sweep reaps them) |
| No resource caps yet | Processes give the *place* for rlimits/cgroups/seccomp; none are wired in any phase above |
| Slower spawn | Process start + socket handshake per sub-agent run, vs a goroutine (§9 Q2) |
