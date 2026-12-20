# Design note — Agents as OS processes

**Status:** Superseded for sub-agent spawning — the `"process"` and `"goroutine"` modes were removed on 2026-12-14; wasm is the only `[agents] spawn` mode now (adr/wasm-agents.md). The P4 supervisor/indexer worker children and the worker wire protocol remain. Originally: Accepted — P1–P4 implemented behind config flags in PR #358; the default flipped to `"process"` after the P1 eval passed the Q2 criterion · **Related:** `adr/agent-boundary.md`, `adr/orchestrator-board.md`,
`adr/process-sessions.md`, `adr/modular_nine.md`, `adr/plugin-http-transport-design.md`,
`docs/glossary.md`, `docs/api.md` · **Amends:** nothing in default behavior until a phase
ships — see §7

**Proposal.** Run sub-agent loops as child **OS processes** of the `nine` binary instead of
goroutines inside the daemon — as **pure loops with no local tools**: the child is only a
client of the daemon's surface. LLM calls go through a daemon-side MCP tool so the one
`llm.Queue` stays in the daemon; tool calls go over MCP (`/api/v1/mcp`, the repo's one
cross-process tool protocol per `adr/modular_nine.md`); HITL and state go over REST; progress
events are POSTed to the daemon's journal like any other sink; the child exposes its own tiny
API (run / status / result / cancel) on a Unix socket. The daemon stays the **single owner of
the SQLite store and the single enforcement point** for roles, grants and journaling: one
process holds one writer and all the in-memory machinery (event sink, HITL gate, LLM queue,
progress fan-out). The same pattern — a child process that is only an API client of the
daemon — is the template for splitting further components out later (§7, P4).

---

## 1. Problem

Sub-agents are goroutines in the daemon process:

- `RunSubAgentSync` and `SpawnSubAgent` (`internal/runtime/subagent.go`) run the child
  `agent.Loop` on an `AgentWorker` in-process. The `run_agent` / `run_agents` handlers reach
  them through `run` / `spawnOne` in `internal/runtime/builder.go`, fanning out with
  goroutines in the `run_agents` handler.
- The child shares everything by pointer: the `AgentStores` handles, the `EventSink`, the
  board, the notification store, the HITL gate, the LLM queue. That is why spawning is
  cheap — and why there is no isolation: one child's panic, OOM or runaway loop is the
  daemon's panic, OOM or runaway loop.
- There is no place to hang per-agent resource limits (memory, CPU, child count) that the
  kernel enforces.

The moment a child is a separate process, "shared by pointer" stops: an `exec`'d child
inherits nothing but the filesystem and open file descriptors. The design question is how
the child reaches shared state — open the same SQLite files again (a second DB owner), or
call the daemon that owns them. This note takes the second.

## 2. What already exists

| Concern | Where | Status |
|---|---|---|
| Tool calls, role-gated | MCP streamable HTTP at `/api/v1/mcp`; `tools/call` proxies to the daemon's `plugin_call` (`internal/api/handlers_mcp.go`, `internal/runtime/handlers.go` `handlePluginCall`), built-ins advertised under the `core` plugin (`handleListTools`) | exists; `nine mcp export` is the CLI direction (`adr/modular_nine.md` §6 P6) |
| LLM completion | none today — needs a small `llm_complete` tool exported over MCP that submits to the daemon's one `llm.Queue.Submit` (`internal/llm/queue.go`) and returns the `Response`; streamed chunks come back as journal events | **new** |
| Memory | `GET /memory`, `GET /memory/value`, operator-only writes `POST/DELETE /memory/value` (`internal/api/openapi.yaml`) | exists |
| Board (detached runs) | full CRUD at `/board`, `/board/{id}` (`openapi.yaml`) | exists |
| Journal read | SSE stream `GET /events` with resume via `Last-Event-ID` (`openapi.yaml`) | exists — read only |
| Journal write (event sink) | none — needs a small `POST /events` append that feeds the existing `eventsink` | **new** |
| HITL ask | `GET /questions` lists pending ask_human questions; answers today arrive over the conversation WebSocket / wire `human_input_answer` (`handlers.go` `handleHumanInputAnswer`) | list exists; **submit + poll for a child is new** (`POST /questions`, then poll or SSE) |
| Notifications | `/notifications` (`openapi.yaml`) | exists |
| Auth | configured Bearer token or session cookie on every `/api/v1/*` path (`internal/api/middleware.go`, `auth_session.go`); address from `[api] host/port` in `nine.toml` | exists for the TCP API; a **scoped child token** is new — Q5 |
| Internal first-party channel | the daemon's Unix socket, always present, file-permission auth — the channel the CLI and `nine api serve` already use | exists; P1 adds an internal HTTP/MCP listener on it (or loopback) so children do not depend on `[api] enabled`, which is **off by default** (`internal/config/config.go` `APIConfig.Enabled`) |
| Spawning and supervising a child | `exec.Command` + per-child Unix socket for plugins (`internal/plugin/manager.go` `startSocket`); `procWatch`, `waitForSocket`, SIGTERM-then-SIGKILL `stopGrace`, `allocSocketPath` (`internal/plugin/process.go`) | exists |
| The binary as its own child | hidden self-subcommands dispatched before any startup: `nine mcp serve` and `nine api serve` (`cmd/nine/main.go`) | exists |
| Confinement of side-effecting tools | file/http/time are **in-process** core handlers deliberately — a subprocess holds the daemon's uid and could read any path or reach instance metadata; only `shell` runs as a subprocess (`nine mcp serve shell`), behind `shell_security.go` (`internal/builtins/builtins.go`) | exists — the child must not re-implement these |

The one boundary this design does *not* cross: `adr/tool-facilities.md` §7 rejected "MCP
reach" for **sandboxed model-authored tools**. An `agent-worker` child is a first-party
component of the daemon, trusted like the `nine api serve` process — a different question.

## 3. Decision: the shape

```
daemon process — single owner of the SQLite store, single enforcement point
serves: internal channel (unix socket / loopback, always on) with REST + MCP,
        optional TCP API /api/v1/* (bearer) · SSE /api/v1/events
│
├── AgentWorker (conversation turn)
│     run_agent(task, role, wait)
│       └── exec ──▶ nine agent-worker   (child process — a pure loop, no local tools)
│                        ├── own tiny API on a Unix socket: POST /run, GET /status,
│                        │   GET /result, POST /cancel   (Unix only — never a TCP listener)
│                        ├── LLM calls → MCP llm_complete → the daemon's single llm.Queue
│                        │   (concurrency cap, rate-limit backoff, Usage recorded
│                        │   store-side for budgets); chunks stream back as journal events
│                        ├── tools → MCP tools/call against the daemon, dispatched through
│                        │   a per-child role-scoped, gate-wrapped dispatcher (never the
│                        │   operator-wide CoreDispatcher) — file/http stay in-process core
│                        │   handlers, shell stays in its confined MCP child
│                        ├── HITL → POST /questions, then poll GET /questions / SSE /events;
│                        │   the human answers through the existing path, the daemon's
│                        │   HITL coordinator resolves the pending row
│                        ├── progress/events → POST /events with agent_id forced from the
│                        │   child's token: the journal is the sink; SSE subscribers
│                        │   (web UI, parent stream) see them as today
│                        └── final result → board_complete / notify via MCP tool calls
│       wait=true: the parent polls the board row (every run is recorded, wait or not) /
│       journal in the store it owns; cancel is SIGTERM (or POST /cancel)
└── plugin processes (unchanged: exec + Unix socket + NDJSON)
```

- **Child entrypoint.** A hidden `nine agent-worker` subcommand dispatched in
  `cmd/nine/main.go` next to `mcp serve`. The daemon passes the assembled system prompt and
  ranked skills in `POST /run` (prompt assembly and the embedder stay daemon-side), so the
  child needs no store access to build its turn. It builds a loop whose `llm.Provider`
  (`internal/llm/provider.go` `Provider`) is an MCP client of `llm_complete` and whose
  dispatcher forwards every tool call to the daemon. It runs, and exits.
- **Authorization and confinement.** The child authenticates with a scoped token (§6) that
  binds `(agentID, role, expiry)`. The daemon dispatches the child's tool calls through a
  dispatcher built for that child — role-scoped and gate-wrapped exactly like a loop's, with
  `subGate` inheritance — **not** through `CoreDispatcher`, which is the operator surface
  (`directCallAgentID`, nil gate; `builder.go` `CoreDispatcher`, `handlers.go`
  `handlePluginCall`). `POST /events` forces `agent_id` from the token and rejects event
  types it does not recognize; a child can never forge another agent's journal rows. The
  child implements no fs/http/shell of its own: confinement (`builtins.go`,
  `capability-grants.md`) stays in the daemon's handlers and the shell plugin process.
- **Spawn helper.** Lift `procWatch` / `waitForSocket` / `allocSocketPath` / `stopGrace` out
  of `internal/plugin` into a shared package; both the plugin manager and the agent spawner
  use it.
- **Call sites.** `run` in `builder.go` spawns a child instead of calling `RunSubAgentSync`;
  `run_agents` becomes process fan-out — real parallelism. The detached `wait=false` path
  simply does not wait: the child completes its board task through the API, and the result
  is delivered as a restricted turn as today.
- **Transport rule.** MCP carries tool-shaped calls only — the core tools and
  `llm_complete`, which rides MCP not because it is an LLM call but because from the
  child's side it is just another tool call (role-gated via `tools/call`, one client, one
  session). REST carries daemon mechanics: state CRUD (memory, board, notifications), HITL
  submit/poll, and the `POST /events` journal sink; streamed LLM chunks come back as
  journal events. The child's own lifecycle API (run/status/result/cancel) is Unix-socket
  HTTP, never TCP. First-party children use the daemon's always-on internal channel
  (Unix socket or loopback listener), independent of `[api] enabled`; the bearer-auth TCP
  API serves external clients, with a REST alias for `llm_complete` deferred to P2 for
  non-MCP clients only — not a second internal path.
- **Wire changes.** Only additions to existing surfaces: `POST /events` (sink append),
  `POST /questions` (HITL submit) and the `llm_complete` MCP tool — each touching the Msg
  fields + constructor, client method, daemon dispatch, handler, `spec/contracts` tables and
  the OpenAPI document per the wire-contract rule in `AGENT.md`. Incompatible changes bump
  `plugin.ProtocolVersion`.

## 4. What crosses the boundary — and what does not

| State | Owner | Child's path |
|---|---|---|
| Memory, journal/events, board, notifications, skills, grants, HITL rows — all store-backed | The daemon, single DB owner | MCP tool calls / REST under the child's scoped token |
| Progress stream | The daemon's journal + SSE fan-out | `POST /events` per (batched) event, `agent_id` forced from the token |
| HITL approval | The daemon's HITL coordinator, owned by the human-watched session (`gateCtx`/`subGate` in `builder.go`) | Submit + poll over REST; identical semantics to a sub-agent today |
| LLM queue (concurrency slots, rate-limit waits) and token usage | The daemon — `llm.Queue.Submit`; usage lands store-side where budgets read it (`process_budget.go` `ProcessUsageAdd`) | The child's `Complete` is an MCP `llm_complete` call; chunks arrive as journal events |
| Tool execution (file, http, time in-process; shell in its confined MCP child; plugins) | The daemon and the plugin manager | The child only sends `tools/call`; it implements nothing itself |
| The loop itself, the child's own API | The child | Local |

Because the child never opens the store and runs no tools locally, there is no second
`AgentStores`, no diverging LRU cache, no split event sink, and no confinement bypass.

## 5. Lifecycle and cancellation

- **Turn cancel** → SIGTERM to the child, `stopGrace` (2 s) then SIGKILL — the
  `plugin/process.go` pattern — or `POST /cancel` on the child's API.
- **Detached runs** (`wait=false`) outlive the turn and the spawning conversation; reaped
  at daemon shutdown. Their board claims carry the child's pid: a claim whose pid is dead
  is requeued at the boot sweep (or by a lease heartbeat), so a crashed worker never
  strands a task as `claimed` forever.
- **Daemon shutdown** → a pid registry (a table in the registry DB, or pidfiles under the
  store dir) written at spawn, swept at boot so a crashed daemon's orphans are killed and
  their claims requeued. `internal/runtime/session_delete.go` already treats cross-process
  children as best-effort; the same applies here.
- **Child exit** → the daemon revokes the child's scoped token (stored in the registry with
  its expiry; enforced per request in `middleware.go`).
- **Child crash mid-run** → the parent sees the exit status, fails the board task
  (`bc.Fail` in `builder.go` `run`) and `run_agent` returns an error; the daemon never sees
  it.

## 6. Config and credentials

The child receives **paths and a token, not the store and not secrets in argv**: the config
path plus a scoped credential via environment — never argv, which `ps` exposes. The token is
**minted by the daemon per child** (Q5, decided): short-lived, carrying the child's
`agentID` and role scope, stored in the registry, revoked on child exit. Because its LLM
calls go through the daemon, the child never needs provider API keys in memory, argv or env;
they stay in `nine.toml`, which — note — remains readable by the same uid, so this is a
reduction of exposure, not an elimination of file access.

## 7. Phasing

| Phase | Work | Default behavior |
|---|---|---|
| P1 | Shared process-supervision package (`internal/proc`); worker wire channel with register binding and forced `agent_id`; scoped-token minting (`worker_token`/`worker_token_validate`, API bearer fallback); per-child role-scoped gated dispatcher; `llm_complete` through the daemon's `llm.Queue` with chunk journaling; `nine agent-worker` child; `[agents] spawn = "goroutine" \| "process"` | `"process"` — flipped after the P1 eval passed Q2 |
| P2 | Per-child gated dispatch (done in P1's channel); `worker_ask`/`worker_answer` HITL verbs; `POST /api/v1/llm/complete` REST alias for non-MCP external clients | unchanged |
| P3 | Detached runs as processes (works via the same spawn path); pidfile registry + boot sweep of orphan workers; requeue of board tasks claimed by dead workers | unchanged |
| P4 | `nine indexer-worker` (`[daemon] related_sessions_index_process`) and `nine supervisor-worker` (`[daemon] supervisor_process`) as API-client children, started through the shared assembly seam (`Assembly.StartIndexer`/`StartSupervisor`, so the eval harness covers them); the supervisor child forwards journaled events over the `supervisor_event` verb and the daemon runs the reaction (2026-11-30); tool hosts for further side-effecting built-ins remain future work | unchanged |

The `[agents] spawn` default flipped from `"goroutine"` to `"process"` after the P1
eval passed the Q2 criterion (LLM-call queueing not worsened): the sub-agent cases
passed on both eval models with every child running `mode=process`, and the full
live corpus showed no collateral regressions.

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
| All built-ins moved to a tool-host process with its own store | Adds a hop to every state-tool call (child → daemon → host), breaks the single enforcement point (grants, journaling) unless the host re-fetches roles per call, and the daemon still needs those tables for delivery and gating. The split that pays is by risk: side-effecting tools (shell — already out; any future ones) in processes, state tools in the daemon |
| Give the child local file/http/shell | Re-opens the confinement hole that moved file/http in-process (`builtins.go`): a subprocess holds the daemon's uid and bypasses grants |
| Keep goroutines | No isolation, no kernel-enforced caps; the problem in §1 stands |
| Sandboxed in-process execution (wasm) | No fs/network; plugins are already processes, so a second sandbox runtime buys nothing |
| One daemon per agent | Store contention across daemons and API fan-out for a single-instance tool; the registry/board model assumes one daemon |

## 9. Open questions

- **Q1 — LLM queue. Decided: the daemon owns it.** The child's `llm.Provider` is an MCP
  client of a new `llm_complete` tool; the request enters the daemon's one `llm.Queue`, so
  the concurrency cap, rate-limit backoff, queue stats (`/status`) and token-usage recording
  all stay single-owner, and provider credentials are used only inside the daemon. The
  rejected alternatives are in §8. Remaining measurement is under Q2: prompt payloads now
  cross the internal channel per call.
- **Q2 — cost. Decided criterion: LLM latency only.** The acceptance test for process mode
  is that an `llm_complete` call from a child queues no worse than from an in-process
  worker; spawn and store-op RPC overhead is measured at P1 without a hard threshold.
  Mitigations: internal-channel transport (unix socket/loopback, not the TCP API), MCP
  session reuse, batched `POST /events` (the `eventsink` already coalesces), few memory
  reads per turn, small leaf-role contexts (`adr/deferred-tool-schemas.md`).
- **Q3 — concurrency cap. Decided: tie to the existing knob.** Concurrent agent-worker
  children share `cfg.Tools.JobWorkers` with plugin jobs, so one cap governs all spawned
  work; beyond it, the over-cap pattern from `internal/runtime/jobs.go` applies
  (reject or queue).
- **Q4 — mixed-version children.** A `nine agent-worker` child is the same binary as the
  daemon (spawned from `os.Executable`), so versions cannot diverge within an install.
- **Q5 — child credential. Decided: scoped minted token.** Short-lived, role-scoped bearer
  token minted by the daemon per child, passed via environment (never argv), bound to the
  child's `agentID` and used for the internal channel's auth; the TCP API's configured
  bearer serves external clients (P2). Transport for first-party children is the daemon's
  always-on internal channel, so `[api] enabled = false` (the default) does not strand
  them.

## Limits

| Limit | Detail |
|---|---|
| Default flipped | `[agents] spawn` defaults to `"process"` since the P1 eval passed the Q2 criterion; `"goroutine"` remains as the opt-out |
| New public endpoints | `POST /events`, `POST /questions` and the `llm_complete` MCP tool widen the API surface, OpenAPI document and `spec/contracts`; they ship with docs and contract tests per `AGENT.md` |
| RPC per store operation and per LLM call | Measured by the Q2 harness: ~80 ms fixed spawn+round-trip overhead per process run; LLM queueing is shared, so LLM latency is unchanged |
| Long LLM calls over HTTP | `llm_complete` is synchronous over the unix socket today; chunks are journaled as events (§3). If HTTP proxies ever front it, the async job-pattern fallback (`jobs.go`) applies |
| Daemon is the single point for shared state and enforcement | Store access, progress, approvals, LLM calls and all tool dispatch route through the daemon; a daemon exit strands children (the boot sweep reaps them and requeues their claims) |
| Token machinery is new | Minting, registry storage, expiry enforcement and revocation-on-exit are built at P1; only a registered worker connection may mint, for its own bound agent id and registered role, ttl default 1h capped at 24h; the configured TCP bearer is unchanged for external clients, and `POST /llm/complete` accepts worker tokens only (the daemon cannot verify `[api].auth_token`) |
| Resource caps beyond memory | `[agents].max_memory_mb` wires RLIMIT_AS into each agent-worker child (env-passed, applied by the child); CPU/nofile/seccomp caps are not wired |
| Child API is Unix-socket only | A TCP listener would be a network-reachable surface; it is deliberately out of scope |
