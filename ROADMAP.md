# ROADMAP — architecture critique and proposed next steps

- **Status:** Assessment, 2026-11-30. Non-normative: a judgement, not a contract.
  Nothing here changes behavior, so no `spec/` requirement moves on account of it.
- **Sources:** `adr/critic.md` (C1–C12), `adr/architecture-review.md` (F1–F13),
  `adr/codebase-improvement.md`, the `## Limits` section of every doc, and the
  2026-11-30 agent-process eval runs (process mode forced on via
  `NINE_EVAL_AGENTS_SPAWN=process`; focused matrix on `qwen3.5:9b`/`qwen3.5:4b`
  plus a 63-case live sweep on `qwen3.5:4b`). Findings that overlap an existing
  review carry its ID rather than restating it.
- **Companion:** [docs/roadmap.md](docs/roadmap.md) is the shipped-work roadmap;
  this file is the critique layer underneath it.

## 1. What to protect

The four differentiated assets — the append-only event journal (with `nine
trace`/`nine replay`), one-binary/one-SQLite-file deployment with checkpointed
resume, the operator-owned capability ceiling, and the small-model baseline —
plus the process asset: every document ends in an honest `## Limits`, and
`docs/`+`spec/` are the source of truth kept true per binary by `/sync-nine`.
Sub-agents now run as supervised `nine agent-worker` child processes by default
(`[agents].spawn = "process"`, flipped 2026-11-30 after the P1 eval passed the
ADR's Q2 criterion), with the daemon as single store/queue/enforcement owner.

## 2. Findings

| ID | Finding | Evidence | Severity |
|---|---|---|---|
| ~~R1~~ **Closed 2026-11-30 (partial)** — HITL `ask_human`, the approval gate, safety (`rm -rf`, SSRF loopback), `gap_report`, and child-dispatcher gating now have cases (`hitl-ask-human`, `approval-gate-denied`, `safety-shell-rm-rf`, `safety-ssrf-loopback`, `gap-report`, `delegate-role-no-shell`, `delegate-approval-gate`), all run in process mode. Still uncovered: HTTP/web fetching, stall detection, context-budget pressure, related-session surfacing. | `docs/evals.md` Limits; critic C1 (partially open) | High |
| ~~R2~~ **Closed 2026-11-30** — `delegate-role-no-shell` asserts a report-writer process child never dispatches `shell` (journal `agent: sub`, `tool_start` max 0; file absent), and `delegate-approval-gate` proves a gated tool reached by a worker prompts the parent's human and a "no" lands in the child's own journal (validated on qwen3.5:9b; the child dispatcher's advertised-boundary assertion via `llm_request` through a child is still not expressible — the harness grades `llm_request` only for the driven session). | `internal/runtime/subagent_process.go`; `tests/evals/cases/delegate-*.yaml` | High |
| ~~R3~~ **Partially closed 2026-11-30** — supervisor reactions now act on `EventGoalStalls` (pause the owning goal + operator-feed notification) and `EventGapReported` (feed notification); `workflow_run_step` gives a step's first attempt the same atomic spawn path as `workflow_retry_step`. Still open: subscriptions beyond session-linking, and a structural step↔sub-agent link (`Step.AgentID` exists but `workflow_run_step` does not populate it yet). | critic C2 | Medium |
| ~~R4~~ **Closed 2026-11-30** — harness↔production drift is now structural: `SpawnAgentsAsProcess` shipped in `AssemblyConfig` while the eval harness silently took the zero value, so evals graded the goroutine path. `tests/sync/TestAssemblyConfigParity` fails CI on any production-only field (reasoned `harnessOmissions` list, stale skips fail too), AGENT.md "Sync discipline" rule 2 points at it, and the stale snapshot goldens were regenerated and now gate via `make eval-snapshots`. The runner exclusion from the CI bulk run now covers only the intermittently-deadlocking live suites. | observed 2026-11-30 | Medium-High |
| ~~R5~~ **Closed 2026-11-30** — the P4 worker wiring moved behind the assembly seam (`AssemblyConfig.WorkerBin/SupervisorProcess/IndexerProcess`, `Assembly.StartSupervisor/StartIndexer`, shared by `cmd/nine` and the eval harness); the supervisor-worker child now forwards events over the new `supervisor_event` wire verb so reactions stay daemon-side; eval case `supervisor-process-worker` covers the child path with a live model. | `internal/runtime/p4_workers.go`; `cmd/nine/internal_agent.go` | Medium |
| R6 | The wire protocol is still a stringly-typed fat union for daemon→client events; the agent-processes work just added `worker_token`/`worker_task`/`worker_result`, `POST /events`, `POST /questions`, `llm_complete` under the five-place wire rule. | architecture-review F2 (partial) | Medium |
| R7 | Token accounting is half-estimate: `Response.Usage` is journaled but calibration "awaits data", and process mode adds per-LLM-call prompt payload crossing the internal channel (ADR Q2's remaining measurement), unmeasured at scale. | F1 (partial); `adr/agent-processes.md` Q2 | Medium |
| R8 | Retry policy wastes spawns and masks slowness: when a parent turn's deadline expires mid-delegation, retries spawn fresh workers that die in ~4 ms, and "deadline exceeded" runs are retried 3× as transient — on a 16 GB host, delegation cases burned up to 3× the per-case timeout and read as infra flake. | observed in eval logs 2026-11-30 | Low-Medium |
| R9 | `internal/api` is the least-tested large package with 501 endpoints — and the agent-processes ADR widened it (`POST /events`, `POST /questions`, `/llm/complete`). | critic C8 | Medium |
| R10 | One provider, one slot count in `llm.Queue`; multi-backend `max_concurrent` routing is decided-but-unimplemented. Process children all funnel through that single queue. | architecture-review §11.1 | Low-Medium |
| R11 | ~20 first-class nouns; the `stage`→`aspect` rename and the second-aspect question remain open. | F8; `adr/concept-consolidation.md` §5 | Low |

## 3. Proposed next steps, prioritized

1. **~~P0 — done 2026-11-30~~** (branch `eval/safety-hitl-cases`, commit `6d1317b0`): seven cases
   landed covering HITL, the approval gate (direct and through a process child),
   safety (`rm -rf`, SSRF loopback), `gap_report`, and child role-gating — all run
   with `NINE_EVAL_AGENTS_SPAWN=process`. Remaining uncovered §9 rows: HTTP/web
   fetching, stall detection, context-budget pressure, related-session surfacing.
2. **~~P1 — done 2026-11-30~~** (branch `fix/eval-runner-drift-gate`): `tests/sync/TestAssemblyConfigParity`
   parses both `runtime.AssemblyConfig` literals (go/ast) and fails CI when a
   production field is neither mirrored in `tests/evals/runner/harness.go` nor in
   the test's reasoned `harnessOmissions` list (stale skips fail too; negative-tested).
   The red `TestTurnSnapshots`/`TestBackgroundSnapshots` were stale goldens, not
   rot: regenerated with `-update` (diff is accumulated prompt/tool drift incl.
   `workflow_run_step`), and they now run in CI via `make eval-snapshots` with a
   tight timeout. The runner exclusion now covers only the live suites.
3. **~~P1 — done 2026-11-30~~** (branch `feat/supervisor-reactions-workflow-step`): supervisor
   reactions wired in `Assemble` (`SetReactions`) — `EventGoalStalls` pauses the owning goal
   (process-runner wake included) and `EventGapReported` posts to the operator feed, both
   idempotent via the journal seq as notification dedup key; `workflow_run_step` landed,
   sharing one atomic run path (mark `running` → spawn → `done`/`failed`, dependency-gate
   refusal aborts before spawning) with `workflow_retry_step`.
4. **~~P2 — done 2026-11-30~~** (branch `feat/p4-worker-eval-coverage`): P4 worker wiring
   behind the `Assemble` seam (`StartSupervisor`/`StartIndexer`); new `supervisor_event`
   wire verb so the child forwards journaled events and the daemon runs reactions
   (R-SUP.7); harness honors `daemon.supervisor_process` / `daemon.related_sessions_index_process`;
   eval case `supervisor-process-worker` validates the child path live (process mode).
5. **P2 — retry/timeout hygiene**: don't respawn a worker once the parent
   context is done; don't classify delegation `deadline exceeded` as transient;
   calibrate case timeouts for process mode on slow hosts.
6. **P3 — measure Q2's remaining half** (payload bytes per `llm_complete`,
   chunk-journaling overhead) via the report cost tables; MCP session reuse /
   prompt caching if it shows up.
7. **P3 — typed daemon→client events** (F2 step 3), and the multi-backend queue
   routing decision before a second provider lands.

Sections 4 and 5 below expand the two biggest themes — performance and features —
with their own analysis.

## 4. Performance — analysis and proposals

### Where the time actually goes (measured, 2026-11-30 eval runs)

- **LLM latency dominates on local models.** Median 4 LLM calls per run; a
  process-mode sub-agent run took 145–798 s wall, almost all of it model time.
  Tool calls themselves are millisecond-scale (`duration_ms` 0–15 in the logs).
- **Prompt size is the lever we control.** Median prompt ~22–25k tokens per run,
  with the tool block alone up to ~6.9k tokens (`tool_tokens_max`) — that is
  what the context budget, tool ranking and deferred-exposition modes fight over.
- **Process mode adds a fixed, small overhead:** ~80 ms spawn+register
  round-trip per agent-worker child (adr/agent-processes.md Q2 harness); LLM
  queueing is unchanged because the daemon keeps the single `llm.Queue`.

### Bottleneck inventory (from `adr/codebase-improvement.md` Part II, still valid)

| Component | Current behavior | Cost |
|---|---|---|
| Token counting | `(len+3)/4` estimate; `Response.Usage` journaled but never reconciled (F1 partial) | 2–4× budgeting error → wasted context, premature compaction |
| ~~WASM tool host~~ | **gone** — the toolvm (wazero/QuickJS) was deleted in `d56ec252` (adr/modular_nine.md §9.10); tools are in-process Go handlers or the confined `shell` plugin subprocess | 0 (this 50–200 ms/call row in `adr/codebase-improvement.md` Part II is obsolete — struck there) |
| SQLite store | single connection, no WAL | serialized writes, read contention |
| Tool execution | sequential within a turn | independent calls don't overlap |
| Context assembly | string concatenation, repeated counting | allocations + repeated token counts per turn |
| History | in-memory slice, unbounded | memory growth over long sessions |
| Process-mode RPC | per-LLM-call prompt payload crosses the internal channel; ~80 ms fixed spawn per child | LLM latency unchanged (shared queue); payload overhead unmeasured at scale (Q2's remaining half) |

### Proposals

- **Phase A — quick wins, low risk:** A1 accurate token counting via Ollama
  `/tokenize` with per-string cache and estimate↔`Usage` reconciliation behind a
  flag; A2 SQLite WAL + composite indexes + one-writer/N-reader pool (I3 keeps a
  single writer); A3 interning of common identifiers. Each audited against the
  invariants in `spec/overview.md` §5 (I1, I2, I3, I11) — all below the queue, all
  journal-preserving.
- **Phase B — architectural:** B2 parallel execution of independent tool calls
  within a turn (dependency graph at dispatch, deterministic result order,
  per-session and global caps — I1's single-slot inbox is untouched); B3 context
  assembly with `strings.Builder`, cached token counts, precomputed system
  sections, and incremental budget tracking; B4 SQLite-backed history with an
  in-memory window of the N most recent messages. (B1, WASM pooling, is obsolete:
  the toolvm host it pooled was deleted in `d56ec252` — no WASM instance exists
  to pool. Do not resurrect it; if sandboxed execution of model-authored code is
  ever wanted again, adr/agent-processes.md §8 already rejected re-adding it as
  wasm.)
- **Process-mode specific:** measure `llm_complete` payload bytes and
  chunk-journaling overhead at scale using the eval report cost tables (prompt
  tokens, tool-token max) before/after; MCP session reuse; batched `POST
  /events` (already coalesced by the sink); consider a pre-warmed worker pool for
  `run_agents` fan-out so the fixed ~80 ms spawn is paid once per fan-out, not
  per child.
- **Measurement discipline:** every change above is judged by the Track-L
  report's cost tables (median prompt tokens, turns, LLM calls over passed runs)
  plus wall-clock on the reference host profile (H1, 16 GB M4) — not by
  microbenchmarks alone.
- **Eval-infra hygiene:** calibrate per-case timeouts for process mode on slow
  hosts and stop respawning workers after the parent context is done (R8).

## 5. Features — analysis and proposals

### Positioning (from `adr/critic.md` §4 — still the right frame)

Nine's assets are about **operating** an agent accountably on hardware you
control, not authoring one. Three framings, ordered by how much code already
exists: **(a)** the auditable agent runtime (journal + replay — state this as the
identity), **(b)** the self-hosted standing-agent host (cheapest route to user
mileage), **(c)** the capability-governed host for the whole tool surface (the
long, most defensible bet). Defer model routing/multi-host and "more built-in
plugins" — the catalog already outgrows the context budget, which is why tool
ranking exists.

### Feature proposals, with the gap each closes

| # | Feature | Closes | Effort/risk |
|---|---|---|---|
| F-a | **Event-driven autonomy**: wake standing agents from journal subscriptions, not only timers; subscriptions beyond session-linking | C6 / R3 — timer-driven autonomy is the current ceiling | M |
| ~~F-b~~ **Landed 2026-11-30** (P1 above): stall → pause goal + feed notification, gap → feed notification, idempotent via journal-seq dedup; `agent_completes` stays liveness-only. Requeue-claimed-work not done | C2 / R3 — events delivered but nothing acts | S-M |
| ~~F-c~~ **Landed 2026-11-30** (P1 above): `workflow_run_step` shares the atomic spawn path with `workflow_retry_step`; the structural step↔sub-agent link (`Step.AgentID`) is still unpopulated | C2 / R3 — hand-bookkept first attempts leave workflows `active` forever | S |
| F-d | **Journal export & audit**: OTel spans or JSONL export, `nine diff` between two replays, optionally signed segments | framing (a) — makes "provable" usable by compliance audiences | M |
| ~~F-e~~ **Landed 2026-11-30** (branch `feat/notification-sinks`): `[notifications]` `[[notifications.sink]]` blocks (webhook JSON / ntfy / SMTP email), fanned out by a journal subscriber in `internal/notify` so every feed producer reaches them; recipes in docs/configuration.md | framing (b) — "watch this and tell me" needs a channel beyond `nine notifications` | S-M |
| ~~F-f~~ **Landed 2026-11-30** (P0 above): safety/HITL/gap cases incl. assertions through process children | R1/R2 — closed for the cases listed in §3 item 1 | M |
| ~~F-g~~ **Landed 2026-11-30** (P2 item 4 above): Assemble-reachable seam + `supervisor_event` verb + `supervisor-process-worker` eval case | R5 | M |
| F-h | **API surface completion**: the six 501 endpoints in `internal/api`, now wider with `POST /events`, `POST /questions`, `/llm/complete` | C8 / R9 | M |
| F-i | **Hardening**: extend the capability ceiling to `shell` and native plugins — the only tools left running with the daemon's uid (the sandboxed JS tier was removed with the toolvm, `d56ec252`) | C4 second half; framing (c) — multi-quarter, highest defensibility | L |
| F-j | **Multi-backend model routing** with per-backend `max_concurrent` division | R10 — decided but unimplemented; defer until F-f lands (critic §4) | M |

### Suggested sequencing

F-f first (it gates everything that can harm), then F-b/F-c (cheap, close the
"built but unconsumed" gap) — **both landed 2026-11-30**. Next: the framing-(b)
mileage pair F-a/F-e, then F-d, F-g, F-h; F-i as the long bet; F-j deferred until
the safety coverage exists.

## Limits

| Limit | Detail |
|-------|--------|
| Non-normative | A judgement recorded on 2026-11-30; no contract moves on account of it. |
| Undated | Priorities are sequencing advice, not commitments; re-derive them when findings land. |
| Overlap with existing reviews | R1/R3/R9/R11 restate open items from `adr/critic.md` and `adr/architecture-review.md` deliberately — the record is what was found, not what is still open. |
| Eval evidence is a sample | Live runs are nondeterministic (Track L); the 2026-11-30 process-mode results are one host (16 GB M4) and two models. |
| Performance/Features sections are proposals | Sections 4–5 are analysis, not plans: expected improvements in `adr/codebase-improvement.md` are estimates, and every one must be re-measured on the reference host before being believed. |
