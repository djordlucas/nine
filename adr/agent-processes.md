# Design note — Agents as OS processes

**Status:** Proposed · **Related:** `adr/agent-boundary.md`, `adr/orchestrator-board.md`,
`adr/process-sessions.md`, `adr/modular_nine.md`, `adr/plugin-http-transport-design.md`,
`docs/glossary.md`, `docs/api.md` · **Amends:** nothing in default behavior until a phase
ships — see §7

**Proposal.** Run sub-agent loops as child **OS processes** of the `nine` binary instead of
goroutines inside the daemon — and give the child **no bespoke wire protocol at all**: it is
just a client of the daemon's existing HTTP surface. Tool calls go over MCP
(`/api/v1/mcp`, the repo's one cross-process tool protocol per `adr/modular_nine.md`),
state and HITL go over REST (`/api/v1/…`), progress events are POSTed to the daemon's
journal like any other sink, LLM calls go through a daemon-side MCP tool so the one
`llm.Queue` stays in the daemon, and the child exposes its own tiny API (run / status /
result / cancel) on a Unix socket. The daemon stays the **single owner of the SQLite
store**; one process holds one writer and all the in-memory machinery (event sink, HITL
gate, LLM queue, progress fan-out). The same pattern — a child process that is only an API
client of the daemon — is the template for splitting further components out later (§7, P4).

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
call the daemon that owns them. This note takes the second: the daemon already serves
everything over HTTP.

## 2. What the daemon already serves over HTTP

| Concern | Surface | Status |
|---|---|---|
| Tool calls, role-gated | MCP streamable HTTP at `/api/v1/mcp`; `tools/call` proxies to the daemon, built-ins advertised under the `core` plugin (`internal/api/handlers_mcp.go`; `adr/modular_nine.md` §6 P6) | exists; `nine mcp export` is the CLI direction |
| LLM completion | none today — needs a small `llm_complete` tool exported over MCP that submits to the daemon's one `llm.Queue` (`internal/llm/queue.go:76`) and returns the `Response`; streamed chunks come back as journal events | **new** |
| Memory | `GET /memory`, `GET /memory/value`, operator-only writes `POST/DELETE /memory/value` (`internal/api/openapi.yaml:178-313`) | exists |
| Board (detached runs) | full CRUD at `/board`, `/board/{id}` (`openapi.yaml:2488-2698`) | exists |
| Journal read | SSE stream `GET /events` with resume via `Last-Event-ID` (`openapi.yaml:1113`) | exists — read only |
| Journal write (event sink) | none — needs a small `POST /events` append that feeds the existing `eventsink` | **new** |
| HITL ask | `GET /questions` lists pending ask_human questions; answers today arrive over the conversation WebSocket / wire `human_input_answer` (`handlers.go:226`) | list exists; **submit + poll for a child is new** (`POST /questions`, then poll or SSE) |
| Notifications | `/notifications` (`openapi.yaml:2114`) | exists |
| Auth | configured Bearer token or session cookie on every `/api/v1/*` path (`internal/api/middleware.go:41`, `auth_session.go:119`); address from `[api] host/port` in `nine.toml` | exists; a **scoped child token** is new — open question Q5 |
| Spawning and supervising a child | `exec.Command` + per-child Unix socket for plugins (`internal/plugin/manager.go:477-485`); `procWatch`, `waitForSocket`, SIGTERM-then-SIGKILL `stopGrace`, `allocSocketPath` (`internal/plugin/process.go`) | exists |
| The binary as its own child | hidden self-subcommands dispatched before any startup: `nine mcp serve` (`cmd/nine/main.go:27`), `nine api serve` (`main.go:33`) | exists |

The one boundary this design does *not* cross: `adr/tool-facilities.md` §7 rejected "MCP
reach" for **sandboxed model-authored tools**. An `agent-worker` child is a first-party
component of the daemon, trusted like the `nine api serve` process — a different question.

## 3. Decision: the shape

```
daemon process — single owner of the SQLite store
serves: REST /api/v1/* · MCP /api/v1/mcp · SSE /api/v1/events
│
├── AgentWorker (conversation turn)
│     run_agent(task, role, wait)
│       └── exec ──▶ nine agent-worker   (child process)
│                        ├── own tiny API on a Unix socket: POST /run, GET /status,
│                        │   GET /result, POST /cancel   (Unix only — never a TCP listener)
│                        ├── core tools (memory_*, board_*, notify_user, …)
│                        │      → MCP tools/call against the daemon, role-gated as today
│                        ├── LLM calls → MCP llm_complete → the daemon's single llm.Queue
│                        │   (concurrency cap, rate-limit backoff, Usage recorded
│                        │   store-side for budgets); chunks stream back as events
│                        ├── HITL → POST /questions, then poll GET /questions / SSE /events;
│                        │   the human answers through the existing path, the daemon's
│                        │   HITL coordinator resolves the pending row
│                        ├── progress/events → POST /events: the journal is the sink;
│                        │   SSE subscribers (web UI, parent stream) see them as today
│                        └── final result → board_complete / notify via MCP tool calls
│       wait=true: the parent polls the board row / journal in the store it owns;
│       no daemon→child socket is needed — cancel is SIGTERM (or POST /cancel)
└── plugin processes (unchanged: exec + Unix socket + NDJSON)
```

- **Child entrypoint.** A hidden `nine agent-worker` subcommand dispatched in
  `cmd/nine/main.go` next to `mcp serve`. It reads `nine.toml` for the API address, takes
  the task over its own Unix-socket API (POST /run), and builds its loop with a dispatcher
  whose core handlers are MCP/REST calls to the daemon and whose `llm.Provider`
  (`internal/llm/provider.go:100`) is an MCP client of `llm_complete`. It runs, and exits.
  It never opens the store and never holds provider credentials.
- **Spawn helper.** Lift `procWatch` / `waitForSocket` / `allocSocketPath` / `stopGrace` out
  of `internal/plugin` into a shared package; both the plugin manager and the agent spawner
  use it.
- **Call sites.** `run` in `builder.go:952` spawns a child instead of calling
  `RunSubAgentSync`; `run_agents` (`builder.go:1030`) becomes process fan-out — real
  parallelism. The detached `wait=false` path (`builder.go:1020`) simply does not wait: the
  child completes its board task through the API, and the result is delivered as a
  restricted turn as today.
- **Wire changes.** Only additions to existing surfaces: `POST /events` (sink append),
  `POST /questions` (HITL submit) and the `llm_complete` MCP tool, per the wire-contract
  rule in `AGENT.md` (Msg fields, client method, daemon dispatch, handler,
  `spec/contracts`). Incompatible changes bump `plugin.ProtocolVersion`.
- **Transport rule.** MCP carries tool-shaped calls only — the core tools and
  `llm_complete`, which rides MCP not because it is an LLM call but because from the
  child's side it is just another tool call (role-gated via `tools/call`, one client, one
  session). REST carries daemon mechanics: state CRUD (memory, board, notifications), HITL
  submit/poll, and the `POST /events` journal sink; its streamed chunks come back as
  journal events. The child's own lifecycle API (run/status/result/cancel) is Unix-socket
  HTTP, never TCP. A REST alias for `llm_complete` is deferred to P2, for non-MCP external
  clients only — not a second internal path.

## 4. What crosses the boundary — and what does not

| State | Owner | Child's path |
|---|---|---|
| Memory, journal/events, board, notifications, skills, grants, HITL rows — all store-backed | The daemon, single DB owner | MCP tool calls / REST, auth as the child's scoped token |
| Progress stream | The daemon's journal + SSE fan-out | `POST /events` per (batched) event — the daemon as sink |
| HITL approval | The daemon's HITL coordinator, owned by the human-watched session (`gateCtx`/`subGate`, `builder.go:1082`) | Submit + poll over REST; identical semantics to a sub-agent today |
| LLM queue (concurrency slots, rate-limit waits) and token usage | The daemon — `llm.Queue.Submit` (`internal/llm/queue.go:76`); usage lands store-side where budgets read it (`process_budget.go:84`) | The child's `Complete` is an MCP `llm_complete` call; chunks arrive as journal events |
| The loop itself, the workspace files, the child's own API | The child | Local; the workspace is the shared filesystem, as today |

Because the child never opens the store, there is no second `AgentStores`, no diverging LRU
cache, no split event sink.

## 5. Lifecycle and cancellation

- **Turn cancel** → SIGTERM to the child, `stopGrace` (2 s) then SIGKILL — the
  `plugin/process.go` pattern — or `POST /cancel` on the child's API.
- **Detached runs** (`wait=false`) outlive the turn and the spawning conversation; reaped
  at daemon shutdown.
- **Daemon shutdown** → a pid registry (a table in the registry DB, or pidfiles under the
  store dir) written at spawn, swept at boot so a crashed daemon's orphans are killed.
  `internal/runtime/session_delete.go:32` already treats cross-process children as
  best-effort; the same applies here.
- **Child crash mid-run** → the parent sees the exit status, fails the board task
  (`bc.Fail`, `builder.go:984`) and `run_agent` returns an error; the daemon never sees it.

## 6. Config and credentials

The child receives **paths and a token, not the store and not secrets in argv**: the config
path (it re-reads `nine.toml` for the API address and non-secret settings), plus a
credential via environment — never argv, which `ps` exposes. Because its LLM calls go
through the daemon, the child never needs provider API keys at all; they stay in the
daemon's config. The credential is a **scoped, short-lived bearer token the daemon mints
per child** (Q5, decided): it carries the child's role scope and an expiry. The daemon's
Unix-socket wire protocol remains a fallback for first-party callers, where socket file
permissions are the authentication — the same trust the `nine api serve` process already
runs under.

## 7. Phasing

| Phase | Work | Default behavior |
|---|---|---|
| P1 | Shared process-supervision package; `POST /events` sink; the `llm_complete` MCP tool; `nine agent-worker` as an MCP/REST client with its own Unix-socket API; swap `run` / `spawnOne` behind `[agents] spawn = "goroutine" \| "process"` | `"goroutine"` — unchanged |
| P2 | HITL submit/poll over REST (`POST /questions` + poll/SSE) so gated sub-agents work as processes | unchanged |
| P3 | Detached board workers (`wait=false`, board-claimed tasks) as long-lived child processes | unchanged |
| P4 | Split more things — each a child process that is only an API client of the daemon: standing-agent supervisor, embedder/indexer, MCP bridge | unchanged |

The `[agents] spawn` default flips from `"goroutine"` to `"process"` only after the P1
eval passes the Q2 criterion (LLM-call queueing not worsened); until then it stays
`"goroutine"`.

Tests: the sub-agent tests in `internal/runtime/protocol_test.go` run in-process loops;
P1 adds a harness flag to run them against the process path, using `internal/replay` to
record and replay child traffic.

## 8. Alternatives considered

| Alternative | Why not |
|---|---|
| Children open the store directly (WAL multi-process) | Two owners of one SQLite file: writers serialize on the database lock, `SQLITE_BUSY` appears under load despite `busy_timeout`, and every in-memory structure (event sink, gate, queue, store LRU cache) silently diverges between processes. WAL makes this *safe*, not *coherent* — kept only as a fallback for a read-only path if an RPC ever proves too slow |
| A bespoke daemon↔child NDJSON socket for task/progress | Duplicates what REST/MCP already carry, and adds a second wire contract to maintain; the wait path is a board-row poll in the store the parent owns, and cancel is a signal |
| Per-process LLM queues in children | The concurrency cap multiplies by the child count, each child retries rate limits independently, and provider credentials would have to reach every child — rejected in favor of the daemon-owned queue via `llm_complete` (§9 Q1) |
| Store-backed rate limiting | A store write on the hottest path in the system; the in-memory queue already serializes retries correctly in one process |
| Keep goroutines | No isolation, no kernel-enforced caps; the problem in §1 stands |
| Sandboxed in-process execution (wasm) | No fs/network; plugins are already processes, so a second sandbox runtime buys nothing |
| One daemon per agent | Store contention across daemons and API fan-out for a single-instance tool; the registry/board model assumes one daemon |

## 9. Open questions

- **Q1 — LLM queue. Decided: the daemon owns it.** The child's `llm.Provider` is an MCP
  client of a new `llm_complete` tool; the request enters the daemon's one `llm.Queue`, so
  the concurrency cap, rate-limit backoff, queue stats (`/status`) and token-usage recording
  all stay single-owner, and provider credentials never leave the daemon's config. The
  rejected alternatives are in §8. Remaining measurement is under Q2: prompt payloads now
  cross HTTP per call.
- **Q2 — cost. Decided criterion: LLM latency only.** The acceptance test for process mode
  is that an `llm_complete` call from a child queues no worse than from an in-process
  worker; spawn and store-op RPC overhead is measured at P1 without a hard threshold.
  Mitigations: streamable-MCP session reuse, batched `POST /events` (the `eventsink`
  already coalesces), few memory reads per turn, small leaf-role contexts
  (`adr/deferred-tool-schemas.md`).
- **Q3 — concurrency cap. Decided: tie to the existing knob.** Concurrent agent-worker
  children share `cfg.Tools.JobWorkers` with plugin jobs, so one cap governs all spawned
  work; beyond it, the over-cap pattern from `internal/runtime/jobs.go:115` applies
  (reject or queue).
- **Q4 — mixed-version children.** A `nine agent-worker` child is the same binary as the
  daemon (spawned from `os.Executable`), so versions cannot diverge within an install.
- **Q5 — child credential. Decided: scoped minted token.** The daemon mints a short-lived,
  role-scoped bearer token per child and passes it via environment (never argv). Uniform
  with every other API client; the Unix-socket wire (file-permission auth) stays a
  fallback for first-party callers, not the child path.

## Limits

| Limit | Detail |
|---|---|
| Proposed, not built | Nothing changes until P1 ships; `[agents] spawn` defaults to `"goroutine"` and flips to `"process"` only after the P1 eval passes the Q2 criterion |
| New public endpoints | `POST /events`, `POST /questions` and the `llm_complete` MCP tool widen the API surface and the OpenAPI document; they ship with docs and contract tests per `AGENT.md` |
| RPC per store operation and per LLM call | Every memory/journal/board access and every prompt crosses HTTP until Q2 is measured; the event sink's batching and MCP session reuse are the main mitigations |
| Daemon is the single point for shared state | Store access, progress, approvals and LLM calls all route through the daemon; a daemon exit strands children (the boot sweep reaps them) |
| No resource caps yet | Processes give the *place* for rlimits/cgroups/seccomp; none are wired in any phase above |
| Child API is Unix-socket only | A TCP listener would be a network-reachable surface; it is deliberately out of scope |
