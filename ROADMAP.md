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
| R1 | The highest-risk surface has zero eval coverage. The corpus grew 28→63 live cases, but HTTP/web, HITL `ask_human`, the approval gate, `gap_report`, stall, safety (`rm -rf`, SSRF), context-budget pressure and related-session surfacing still have no case; the `hitl` and `safety` tiers are aspirational. | `docs/evals.md` Limits; critic C1 (still open) | High |
| R2 | Process mode added a new enforcement surface that is untested: the per-child role-scoped gated dispatcher (`AgentBuilder.WorkerDispatcher`). No eval asserts `tool_advertised_none_of` *through a child*, or that a gated tool reached by a worker still prompts the parent's human. Delegation safety in the new default is assumed, not measured. | `internal/runtime/subagent_process.go` | High |
| R3 | Supervisor, `gap_report` and subscriptions are built with nothing consuming them; workflows have no structural link from a step to the sub-agent running it. | critic C2; `supervisor.go` switch no-op arm still present | Medium |
| R4 | Harness↔production drift is a recurring structural failure mode, and the guard is a nag, not enforcement: `SpawnAgentsAsProcess` shipped in `AssemblyConfig` while the eval harness silently took the zero value, so evals graded the goroutine path. Separately, `TestTurnSnapshots`/`TestBackgroundSnapshots` are red on a clean tree and `tests/evals/runner` is excluded from CI, so that drift accumulates invisibly. | `.claude/hooks/eval-harness-guard.sh`; observed 2026-11-30 | Medium-High |
| R5 | P4 workers (`[daemon] supervisor_process`, `related_sessions_index_process`) are wired in `cmd/nine/internal_agent.go`, outside `runtime.Assemble` — the in-process eval harness cannot reach them, so they have no model coverage. | `cmd/nine/internal_agent.go:76,95` | Medium |
| R6 | The wire protocol is still a stringly-typed fat union for daemon→client events; the agent-processes work just added `worker_token`/`worker_task`/`worker_result`, `POST /events`, `POST /questions`, `llm_complete` under the five-place wire rule. | architecture-review F2 (partial) | Medium |
| R7 | Token accounting is half-estimate: `Response.Usage` is journaled but calibration "awaits data", and process mode adds per-LLM-call prompt payload crossing the internal channel (ADR Q2's remaining measurement), unmeasured at scale. | F1 (partial); `adr/agent-processes.md` Q2 | Medium |
| R8 | Retry policy wastes spawns and masks slowness: when a parent turn's deadline expires mid-delegation, retries spawn fresh workers that die in ~4 ms, and "deadline exceeded" runs are retried 3× as transient — on a 16 GB host, delegation cases burned up to 3× the per-case timeout and read as infra flake. | observed in eval logs 2026-11-30 | Low-Medium |
| R9 | `internal/api` is the least-tested large package with 501 endpoints — and the agent-processes ADR widened it (`POST /events`, `POST /questions`, `/llm/complete`). | critic C8 | Medium |
| R10 | One provider, one slot count in `llm.Queue`; multi-backend `max_concurrent` routing is decided-but-unimplemented. Process children all funnel through that single queue. | architecture-review §11.1 | Low-Medium |
| R11 | ~20 first-class nouns; the `stage`→`aspect` rename and the second-aspect question remain open. | F8; `adr/concept-consolidation.md` §5 | Low |

## 3. Proposed next steps, prioritized

1. **P0 — close the safety/HITL eval gap, including through process children.**
   Add cases for every uncovered §9 row of `docs/evals.md`; specifically assert
   the child dispatcher (restricted role never advertises/executes forbidden
   tools; gated tool still prompts the parent's human). Run them with
   `NINE_EVAL_AGENTS_SPAWN=process` — now the production default.
2. **P1 — make harness/production drift structural.** A CI check (not a stop
   hook) diffing the `AssemblyConfig` literal between `cmd/nine/daemon.go` and
   `tests/evals/runner/harness.go`; fix or quarantine the red snapshot tests so
   "runner excluded from CI" stops meaning "rot allowed".
3. **P1 — give `gap_report`/stall a consumer** (at minimum: notification +
   pause the goal), and land C2's cheap fix `workflow_run_step` so a step's
   first attempt gets the same atomic spawn path as retries.
4. **P2 — P4 eval coverage**: move the supervisor/indexer worker wiring behind
   an `Assemble`-reachable seam, or drive it through the `tests/integration`
   path that runs a real binary daemon.
5. **P2 — retry/timeout hygiene**: don't respawn a worker once the parent
   context is done; don't classify delegation `deadline exceeded` as transient;
   calibrate case timeouts for process mode on slow hosts.
6. **P3 — measure Q2's remaining half** (payload bytes per `llm_complete`,
   chunk-journaling overhead) via the report cost tables; MCP session reuse /
   prompt caching if it shows up.
7. **P3 — typed daemon→client events** (F2 step 3), and the multi-backend queue
   routing decision before a second provider lands.

## Limits

| Limit | Detail |
|-------|--------|
| Non-normative | A judgement recorded on 2026-11-30; no contract moves on account of it. |
| Undated | Priorities are sequencing advice, not commitments; re-derive them when findings land. |
| Overlap with existing reviews | R1/R3/R9/R11 restate open items from `adr/critic.md` and `adr/architecture-review.md` deliberately — the record is what was found, not what is still open. |
| Eval evidence is a sample | Live runs are nondeterministic (Track L); the 2026-11-30 process-mode results are one host (16 GB M4) and two models. |
