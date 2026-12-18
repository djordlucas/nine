# ADR — decision records and implementation notes

This directory holds the **record of how Nine got here**: design notes,
investigation reports, implementation plans, and reviews. It is reference
material for people working on Nine.

It is **not embedded in the `nine` binary**. `nine docs` and the model's own
`doc_search` see `docs/` only, and that is deliberate — the embedded docs
describe how Nine works *now*, and a plan for work already finished would
answer questions about the present with the reasoning of the past.

## What goes where

| | `docs/` | `adr/` |
|---|---|---|
| Answers | how Nine works today | why it works that way |
| Audience | users and operators | people changing Nine |
| Tense | present | historical |
| Code references | avoided — components and concepts instead | expected: file paths, symbols, commits |
| Embedded | yes | no |

A document belongs here if its value is the *record* — the options weighed, the
migration sequence, the problem that motivated a change. A document belongs in
`docs/` if someone would read it to find out what Nine does.

The distinction is not "finished vs unfinished". Most of what is here is
complete; that is precisely why it moved. A design note whose design is now
simply *how Nine works* has had its content absorbed into `docs/`, and what
remains here is the reasoning.

## Contents

Sorted by status, then by subject. "Superseded" records a decision that later
changed; the document stays as the record and is not rewritten.

### Implemented

| Document | What it records | Shipped |
|----------|-----------------|---------|
| `architecture-review.md` | Rev-2 review: findings F1–F13, severity, sequencing | 2026-08-21, all closed |
| `concept-consolidation.md` | C1–C7: stages, reflection and goal bookkeeping, consolidated | 2026-08-19 |
| `daemon-assembly-refactor.md` | Collapsing two wiring paths into one `runtime.Assemble` | `cea290d` |
| `plugin-http-transport-design.md` | HTTP over a Unix socket for plugins: constraints and phased rollout | yes |
| `rich-js-tools.md` | The JS environment a sandboxed-tool author can call | yes |
| `thinking-and-planning.md` | Thinking and planning modes, M1–M7 | yes |
| `tool-exposition.md` | Top-K ranking vs. on-demand lookup; the hybrid is live behavior | yes |
| `tool-output-spill.md` | Spilling oversized tool output to the store, passing it back by reference | yes |
| `architecture-wiring.md` | Boot order, end-to-end data flows, component map. Names types and call sites. | yes |
| `roles-design.md` | Worker kinds as data; migration off depth-based gating | yes |
| `capability-grants.md` | Defaulting both tool tiers on, and moving the generated tier's ceiling into the store so an operator can grant a requested capability without a restart | 2026-09-27 |
| `file-namespaces.md` | The workspace as the agent's only file namespace: external changes, editing large files, deletion to a trash. Retires `file_store`. Three divergences corrected in place; document extraction unbuilt. | phases 1–8, 2026-09-21 |
| `standing-tools.md` | Running a resumable tool on its own cadence. A second run mode, not a second kind of tool. | yes — `R-TVM.20`, all five phases |
| `process-sessions.md` | Two kinds of session: conversations (a person drives) and process sessions (a process drives). Goal sessions, standing agents, self-reflection, condition triggers, standing tools and reactions become process sessions; adds processes Nine writes, an `llm` capability under operator-authored roles, a private `sql` database, pipes between processes (`report_to`), revision with rollback, genesis. Amends R-SUB.7 | phases 1–8, 2026-10-12 |

### Proposed

| Document | What it records |
|----------|-----------------|
| `accurate-token-counting.md` | Real tokenizer behind a feature flag, replacing the character estimate |
| `agent-boundary.md` | Splitting Nine into a runtime and an agent behind one interface; today's behavior becomes the internal agent, and a mode lets an external agent (an API client) drive the runtime instead |
| `agent-processes.md` | Running sub-agent loops as child OS processes of the `nine` binary that are only clients of the daemon's HTTP surface — MCP for tool calls, REST for state and HITL, the journal as the event sink — with the daemon staying the single store owner; the template for splitting further components into processes |
| `agents-concept.md` | Moving the conversations concept to an agents concept — complete: requirements `A1`–`A8`, analysis, sequencing, test plan, all questions resolved |
| `coded-sub-agents.md` | A delegation whose child is a program, not a ReAct loop: `run_agent({ program })` to wait, a board to post without waiting; `nine:llm` (`ask` with fresh contexts, a bounded `agent`, the run's `evidence`); runtime checks (text results, validated structure, step warning, repeated calls, alike delegations, task admission, undo of failed runs, a trial for written programs); `nine:check` (claims kept only when the evidence carries them); the model-layer changes this needs and an optional MLX provider. Each of five's findings is listed as adopted, adapted, existing or not adopted, and Node is not. Domain-free |
| `codebase-improvement.md` | Design note: prioritized improvements across the tree |
| `critic.md` | Assessment of the feature set, the limits and the positioning: findings `C1`–`C11`, what is differentiated, and where Nine should be aimed |
| `deferred-tool-schemas.md` | Cutting base tool-schema cost from ~8k to ~2k tokens: a small resident set, the rest listed by name, load-on-demand with promotion. Adds an A/B exposition arm and new cases to the evals. Amends R-ROLE.4. Phases 0 (schema hygiene), 1 (eval arms, cost report, cases, resident set from frequency) and 2 (`deferred` mode, opt-in) built (2026-10-14); phase 3's first sweep added `hybrid`, deferred plus the best-ranked few tools, which regresses at 9 runs, most on 4b (2026-10-15) |
| `durable-and-long-running-tools.md` | Giving a sandboxed tool memory and letting work outlive a turn. Amends I-TVM.3. |
| `generated-tool-authoring-loop.md` | Shortening the write→fail→rewrite loop for agent-authored tools: parse at write time, dry-run, logs on failure, stdlib gaps, catalog hygiene. |
| `event-log.md` | Investigation behind the session journal. Written against PostgreSQL; the store is SQLite. |
| `modular_nine.md` | MCP as the only cross-process tool protocol: built-ins stay direct Go calls in the dispatcher, `shell`/plugins/external servers reached via one MCP client, plugin envelope retired, toolvm removed (shipped tools translated to Go; model-authored tools refactored separately). Architectures compared, phased migration, test plan, open questions answered 2026-11-08; P1+P5+P4+P6 built 2026-11-08 (toolvm deleted, config schema 3; `nine mcp export` + API `/mcp`) |
| `orchestrator-board.md` | The orchestrator pattern on current mechanisms: a durable shared task queue (the board, a `board_tasks` store table with `board_*` role-granted tools) that one orchestrator session plans and posts onto and role-constrained worker sessions (sub-agents or processes) claim from and complete; revives `coded-sub-agents.md` §5's board without the deleted toolvm. Guards: depth, queue bound, budget, duplicate and injection framing; alternatives, open questions, phasing, test plan |
| `personality-pattern.md` | Packaging complete Nine instances as specialized agents; self-model bootstrapping |
| `predefined-agents-design.md` | Standing agents as config-seeded goals: motivation, work breakdown, phasing |
| `reactive-events.md` | Event subscriptions: reacting to the journal |
| `runtime-platform.md` | The runtime as a Wasm platform: the wasm-runner exposes runtime capabilities (llm, store, journal, tools) as typed WIT imports that agent modules consume, and modules may export tooling back to the dispatcher. Storage becomes one capability (swappable backend module kind), extended to truly distributed multi-node: a Raft consensus layer for authoritative state plus a gossip event mesh for the journal, with S3 demoted to snapshots/DR. Daemon keeps policy; runner keeps hosting |
| `tool-facilities.md` | Host-injected credentials, a wider HTTP method allowlist, streaming progress, and reactions as a third run mode delivered by `reactions_get`. Rejects tool→tool dispatch and MCP reach. |
| `web-ui.md` | A web UI embedded in the binary: Preact, served at `/`, cookie sessions, a daemon-wide event stream, endpoints for the CLI-only features; all six phases built (2026-10-15) |
| `wasm-agents.md` | Agent loops and tool code as Wasm modules (regular Go compiler → wasip1 or wasip2, executed only by a single wasm-runner child process — it embeds wasmtime, supports both wasm modes, and its built binary is embedded in `nine` as a data asset, so the daemon never links a Wasm runtime): a third `[agents] spawn = "wasm"` mode, a Wasm plugin tier, and a gated model-written-Go tool compiled by an optional Go-toolset MCP plugin so the toolchain stays out of the Nine image |

### Superseded

| Document | What changed |
|----------|--------------|
| `tui-boxed-messages.md` | Boxed message rendering in the TUI. The TUI was removed for the web UI (`web-ui.md`). |
| `tui-slash-suggestions.md` | Slash-command suggestions in the TUI. The TUI was removed for the web UI (`web-ui.md`). |

### Superseded in part

| Document | What changed |
|----------|--------------|
| `single-container.md` | The single-container design. The browser plugin it assumes no longer exists — browser automation is an `[[mcp.server]]`. |
| `event-log.md` | Assumes a PostgreSQL store; persistence is a single SQLite file. |

### Not about Nine

| Document | What it records |
|----------|-----------------|
| `github-hardening.md` | GitHub repository configuration for public release: secret audit, branch protection, scanning, metadata. Kept here so it does not ship in the binary. |

## Limits

| Limit | Detail |
|-------|--------|
| Status is recorded by hand | Each document's `**Status:**` line and this index are updated manually; a stale status is possible. Trust the document over the index. |
| Proposed documents may never ship | Nothing here is a commitment. A proposal that was rejected keeps its `Proposed` status rather than being deleted. |
