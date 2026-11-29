# Design note — Agents as OS processes

**Status:** Proposed · **Related:** `adr/agent-boundary.md`, `adr/orchestrator-board.md`,
`adr/process-sessions.md`, `adr/plugin-http-transport-design.md`, `adr/modular_nine.md`,
`docs/glossary.md` · **Amends:** nothing in default behavior until a phase ships — see §7

**Proposal.** Run sub-agent loops as child **OS processes** of the `nine` binary instead of
goroutines inside the daemon: each `run_agent` / `run_agents` task spawns a hidden
`nine agent-worker` child, supervised exactly like a plugin, coordinated through the shared
SQLite files and a Unix-socket message stream. Today every sub-agent is a goroutine
(`internal/runtime/subagent.go`) sharing the daemon's memory by pointer, so a panicking,
hung or memory-hungry child takes the daemon down with it and no per-agent resource cap
exists. The same spawn-plus-socket pattern is the template for splitting further components
out of the daemon later (§7, phase 4).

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

## 2. Why processes are feasible now

Every piece the child needs already works across a process boundary:

| Piece | Where it already exists |
|---|---|
| Durable state in files, not memory | Registry at `[memory].path` plus one DB per agent at `<dir>/agents/<agentID>.db` (`internal/memory/agent_stores.go:11-15`); WAL + `busy_timeout(5000)` + page cap in the DSN make multi-process access safe (`internal/sqldb/sqldb.go:56`), one connection per process (`SetMaxOpenConns(1)`) |
| Spawning and supervising a child | `exec.Command` + per-child Unix socket for plugins (`internal/plugin/manager.go:477-485`); `procWatch`, `waitForSocket`, SIGTERM-then-SIGKILL `stopGrace`, `allocSocketPath` (`internal/plugin/process.go`, `manager.go:601`) |
| The binary as its own child | Hidden self-subcommands already dispatched before any startup: `nine mcp serve` (`cmd/nine/main.go:27`) and `nine api serve`, a whole separate process speaking the NDJSON wire protocol to the daemon over a Unix socket (`cmd/nine/main.go:33`, `cmd/nine/api.go`) |
| Wire messages | `internal/protocol` (newline-delimited JSON `Msg` with constructors), reused for progress events and the final result |

The one thing a child cannot inherit is the parent's address space: `exec` replaces it, so
the child **opens the same SQLite files a second time** and rebuilds its loop against them.
That is safe because of the WAL DSN above, and it is the whole cost — everything not in a
file must be proxied (§4).

## 3. Decision: the shape

```
daemon process
├── AgentWorker (conversation turn)
│     run_agent(task, role, wait)
│       └── exec ──▶ nine agent-worker  (child process)
│                        ├── opens [memory].path registry + agents/<subID>.db
│                        ├── rebuilds the loop: role, tools, provider from config + store
│                        ├── streams protocol.Msg progress events over the unix socket
│                        └── sends one final-result message, then exits
│       parent maps exit status + result message → done / failed / timed_out
└── plugin processes (existing: exec + unix socket + NDJSON, same supervision helpers)
```

- **Child entrypoint.** A hidden `nine agent-worker` subcommand dispatched in `cmd/nine/main.go`
  next to `mcp serve`, taking the config path, store dir, agent ID, role and socket path via
  argv/env. It loads the config itself, opens `AgentStores`, builds the loop the way
  `AgentBuilder.build` does today (`internal/runtime/builder.go:453`), runs one turn, and
  streams events until the loop's final answer.
- **Spawn helper.** Lift `procWatch` / `waitForSocket` / `allocSocketPath` / `stopGrace` out
  of `internal/plugin` into a shared package (they are already process-generic) and have both
  the plugin manager and the agent spawner use it.
- **Call sites.** `run` in `builder.go:952` spawns a child instead of calling
  `RunSubAgentSync`; `run_agents` (`builder.go:1030`) becomes process fan-out, which is real
  parallelism rather than scheduler parallelism. The detached `wait=false` path
  (`builder.go:1020`, `context.WithoutCancel`) simply does not wait: the board task and the
  notification are already durable, so the result delivery needs no in-process handle.
- **Wire.** Reuse `protocol.Msg`: the parent sends the task as one message; the child
  streams tool/thinking progress events (the same events the in-process `subProgress`
  closure forwards at `builder.go:959`); one final message carries the answer or error.
  Incompatible additions bump `plugin.ProtocolVersion` per the wire-contract rule in
  `AGENT.md`.

## 4. What does not cross the boundary

| State | In the daemon today | In the child process |
|---|---|---|
| Conversations, kv, events/journal, board, notifications, skills, grants | `memory.Store` on SQLite | Re-opened from the same files — shared |
| Progress stream | In-memory subscriber fan-out (`emitProgressEvent`) | Streamed over the socket, fanned out by the parent |
| HITL approval gate | In-memory channels keyed by session (`gateCtx` / `subGate`, `builder.go:1082`) | Durable pending-request rows the child polls, or prompts proxied over the socket to the parent's gate owner |
| LLM queue (concurrency slots, rate-limit retry waits) | `llm.Queue`, in-memory per process (`internal/llm/queue.go:47`) | The child gets its **own** queue — see open question Q1 |
| Embedder / related-session indexer | In-memory, daemon-side | Rebuilt in the child, or skipped for sub-agents |

## 5. Lifecycle and cancellation

- **Turn cancel** → SIGTERM to the child, `stopGrace` (2 s) then SIGKILL — the
  `plugin/process.go` pattern, reused.
- **Detached runs** (`wait=false`) outlive the turn and the spawning conversation; they are
  reaped at daemon shutdown, not before.
- **Daemon shutdown** → a pid registry (a table in the registry DB, or pidfiles under the
  store dir) written at spawn, swept at boot so a crashed daemon's orphans are killed.
  `internal/runtime/session_delete.go:32` already treats cross-process children as
  best-effort — the same applies here.
- **Child crash mid-run** → the board task is failed (`bc.Fail`, `builder.go:984`) and the
  parent's `run_agent` returns an error; the daemon never sees it.

## 6. Config and credentials

The child receives **paths, not secrets**: config path, store dir, socket path. It re-reads
`nine.toml` itself, so credentials stay in the file with its existing permissions. Nothing
secret goes into argv (visible in `ps`) or the environment beyond what plugin env injection
already does deliberately (`internal/plugin/env.go`).

## 7. Phasing

| Phase | Work | Default behavior |
|---|---|---|
| P1 | Shared process-supervision package; `nine agent-worker` subcommand; spawn helper; swap `run` / `spawnOne` behind `[agents] spawn = "goroutine" \| "process"` | `"goroutine"` — unchanged |
| P2 | HITL gate proxying over the socket (or durable-row polling) so gated sub-agents work as processes | unchanged |
| P3 | Detached board workers (`wait=false`, board-claimed tasks) as long-lived child processes | unchanged |
| P4 | Split more things, each over the same spawn + socket pattern: standing-agent supervisor, MCP bridge, embedder/indexer as a service process | unchanged |

Tests: the sub-agent tests in `internal/runtime/protocol_test.go` run in-process loops;
P1 adds a harness flag to run them against the process path, using `internal/replay` to
record and replay child traffic.

## 8. Alternatives considered

| Alternative | Why not |
|---|---|
| Keep goroutines | No isolation, no kernel-enforced caps; the problem in §1 stands |
| Sandboxed in-process execution (wasm) | No fs/network; plugins are already processes, so a second sandbox runtime buys nothing |
| One daemon per agent | Store contention across daemons and API fan-out for a single-instance tool; the registry/board model assumes one daemon |

## 9. Open questions

- **Q1 — LLM queue.** `llm.Queue` is in-memory and per-process, so a child process gets its
  own concurrency slots and its own rate-limit retry waits; daemon-wide throttling would
  not apply. Options: leave per-process, move rate limiting into the store, or proxy LLM
  calls through the daemon over the socket. Decided at P1.
- **Q2 — spawn cost.** A child costs process start + socket handshake (~ms–100 ms) where a
  goroutine costs µs. Fine for `run_agent` task granularity; measured at P1.
- **Q3 — concurrency cap.** `run_agents` with N tasks spawns N processes; the over-cap
  pattern from `internal/runtime/jobs.go:115` (reject or queue beyond a limit) applies.
- **Q4 — mixed-version children.** A `nine agent-worker` child is the same binary as the
  daemon (spawned from `os.Executable`), so versions cannot diverge within an install.

## Limits

| Limit | Detail |
|---|---|
| Proposed, not built | Nothing here changes default behavior; `[agents] spawn` defaults to `"goroutine"` in every phase until flipped |
| Per-process LLM queue | Until Q1 is resolved, child processes do not share the daemon's concurrency slots or rate-limit waits |
| In-memory handles lost | Progress, HITL gating and the embedder must be proxied or rebuilt per child (§4); this is most of the implementation work |
| No resource caps yet | Processes give the *place* for rlimits/cgroups/seccomp; none are wired in any phase above |
| Slower spawn | Process start + socket handshake per sub-agent run, vs a goroutine (§9 Q2) |
