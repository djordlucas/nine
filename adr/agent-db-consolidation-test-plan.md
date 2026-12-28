# Test plan — agent-db-consolidation implementation on hardware

**Status:** Active · **Date:** 2026-12-27 · **Related:**
`adr/agent-db-consolidation.md` (the design under test) · **Covers:** the
phased implementation of that design — phase 1 (skills agent-scoped, §3),
phase 2 (the agent database as the unit: export/import, identity, version
history, §1/§7a/§8), phase 3 (boards agent-owned, §6), and the loop language
(phase 10, T7b).

This plan verifies, on real hardware with real data, that each phase behaves
as the design specifies. Sections T1–T3 cover merged or in-flight phases; T4+
covers what is still ahead so the same plan carries forward.

## 0. Setup and safety (before every phase)

| # | Step | Why |
|---|------|-----|
| 0.1 | Back up the whole data dir (`nine.db` plus `agents/` including `-wal`/`-shm`) before booting a new build | Phase migrations are one-shot, kv-flagged; they cannot be re-run against a modified tree |
| 0.2 | Keep a second, scratch instance (separate `nine.toml`, socket path, `NINE_DB_PATH`, workspace root) for import/export tests | §7a recognition requires a *different* daemon to prove "unrecognized until approved" |
| 0.3 | Build the branch under test (`npm ci && npm run build`) and run the daemon against the restored data dir | The tests assume the built binary |
| 0.4 | Capture daemon logs per run | Each phase is observable in its log lines (listed per section) |
| 0.5 | Run `npm test` once on the hardware per phase | Catches platform-specific SQLite/better-sqlite3 differences (ARM vs x86, filesystem ordering) |

Log lines that matter: `migrated skills into agent databases`, `migrated
agent version history into agent databases`, `migrated board tasks into agent
databases`, `agent database not recognized (imported; agent_approve adopts
it)`, `adopted imported agent database`, `agent database kept: sessions
still reference it`.

## T1 — Skills are agent-scoped (§3, phase 1)

Prerequisite: a data dir with at least two stored agents and agent-authored
skills from before the upgrade.

| # | Test | Expected |
|---|------|----------|
| 1.1 | Boot once on the restored pre-upgrade data dir | `migrated skills into agent databases` logged exactly once (first boot only) |
| 1.2 | Start a session under agent A; `skill_list` | A sees built-in **and** user (`[skills].user_dir`) skills |
| 1.3 | From A's session `skill_write` a skill; from B's session `skill_read` it | B gets "not found" — the skill lives only in A's database |
| 1.4 | Inspect files: the skill exists in `agents/<A>.db`, not in the registry's skills table | Ownership moved |
| 1.5 | Restart twice more | The skill is neither resurrected nor duplicated |
| 1.6 | Create a new agent, run its first session | Provisioned with built-ins and user skills on first open |
| 1.7 | Edit a `[skills].user_dir` file, restart | All agents see the update |
| 1.8 | Operator skill list, then a Builder skill create | Catalog complete (fan-out + fallback); the created skill lands in the default agent's database |
| 1.9 | Delete it via the operator surface | Gone from the default agent's store |
| 1.10 | `skill_search` from A and B (embedder configured) | Each ranks its own namespace only |

## T2 — The agent database is the unit (§1, §7a, §8, phase 2)

Prerequisite: the source daemon (real data) plus the scratch daemon (0.2).

### Export

| # | Test | Expected |
|---|------|----------|
| 2.1 | `agent_export` an agent with history | Bundle holds `agent.json` (version 2, `db_sha256`, `db_size`) and `agent.db` |
| 2.2 | Export the same agent twice | Hashes differ (fresh `VACUUM INTO` snapshot) but both import cleanly |
| 2.3 | Export mid-turn on a live session | Succeeds; the snapshot imports as a consistent database |
| 2.4 | `sha256sum` the extracted `agent.db` against the manifest | Match |

### Import and trust

| # | Test | Expected |
|---|------|----------|
| 2.5 | Import the bundle on the scratch daemon | Agent staged; `agent_run` refuses until approve |
| 2.6 | Inspect the scratch daemon's files | The staged agent's `agents/<id>.db` holds the imported state; nothing from it executed |
| 2.7 | Scratch daemon boot log | `agent database not recognized (imported; ...)` — the file keeps its source daemon's ID |
| 2.8 | `agent_approve` | `adopted imported agent database`; the bundle's sessions are listed, routable and intact; `agent_versions` re-keyed to the new ID |
| 2.9 | Flip one byte in the tar's `agent.db` payload; import | Refused: `agent.db hash mismatch`, nothing loads |
| 2.10 | Import a truncated tar | Refused with a parse error; no staged agent |

### Identity and deletion

| # | Test | Expected |
|---|------|----------|
| 2.11 | Restart the source daemon | No unrecognized warnings for natively created agents |
| 2.12 | Boot a pre-upgrade data dir once, then again | First boot adopts identities; the second is quiet |
| 2.13 | `agent_delete` an agent with no sessions | Its `agents/<id>.db` (and sidecars) is gone |
| 2.14 | `agent_delete` an agent with a live session | File kept with the `agent database kept` warning; the session keeps working |
| 2.15 | Delete then re-create an agent with the same name | Fresh database, no resurrected history |
| 2.16 | Export → import+approve → re-export → import again | State survives two hops: skills, conversations, version history |

## T3 — Boards are agent-owned (§6, phase 3)

Prerequisite: at least two stored agents with running sessions; a
`boardworker` process configured (`tool = "boardworker"`, a short `every`).

| # | Test | Expected |
|---|------|----------|
| 3.1 | Operator post naming agent A (`agent_id` in `board_create`) | The task lands in A's database only |
| 3.2 | Unnamed operator post | Lands on the default agent's board |
| 3.3 | A's session `board_post`; B's session `board_list` | B's list is empty — no cross-agent pool |
| 3.4 | B's worker tries `board_claim` on A's task id | Refused: not queued (not on B's board) |
| 3.5 | A's boardworker claims on its clock | Claims A's oldest queued task only, never B's |
| 3.6 | Complete a task | `task_done` journals to the acting agent's own journal (§6a) and surfaces on the merged feed (`nine trace`, web UI) |
| 3.7 | Boot on pre-upgrade data with legacy `board_tasks` | `migrated board tasks into agent databases` once; claims attributed by claimant/poster survive (status, timestamps intact); unattributable rows land on the default agent's board |
| 3.8 | Delete a task from an agent's board; restart | Not resurrected by the one-time migration |
| 3.9 | Kill an agent-worker mid-claim (SIGKILL), restart the daemon | The orphaned `running` task is requeued on **its own agent's** board only; other agents' boards untouched |
| 3.10 | Operator `nine board list` / web UI Board section | Merged view across agents, newest first |

## T4 — Processes and schedules are agent-owned (§1/§2b, phase 6)

Process and goal rows live in the owning agent's database: a process belongs to
the agent its session runs from, a goal-bound one to the agent that holds the
goal, and a sessionless one (config-declared watchers, self-reflection) to the
default agent. The daemon's runner fans out across the open agent databases,
so each agent's schedules fire from its own file; the registry keeps only the
pre-agents copy until the boot migration carries it off.

| # | Test | Expected |
|---|------|----------|
| 4.1 | Cron/every process under agent A | Fires while A's store is open; the daemon wakes A for due schedules |
| 4.2 | Stop the daemon across a schedule boundary; restart | Missed fires run per catch-up — not lost, not double-run |
| 4.3 | Two agents with identical schedule configs | Each fires independently from its own database |
| 4.4 | `[[process]]` after the change | The block's row lands in the default agent's database, not the registry's; `[processes]` caps and `authoritative` stay in `nine.toml` |
| 4.5 | The §2b shrink: change a block's tool/args/clock and reboot | The stored definition wins — the block seeded it once and never clobbers it; removing the block still deletes the process |
| 4.6 | `nine process update` / `PATCH /processes/{id}` | Tool, args and clock change through the process backend into the agent database; run state and cursor kept, an args change restarts the cycle; bad patches (empty tool, both clocks, bad duration/cron) refused |

## T5 — Grants: registry state, fail-closed (§7a/§4, phase 4)

The wire surface is `nine grants workspace grant|deny|revoke <agent-id>` (or
`grants_decide` with `agent_id`); the REST decide verb stays request-based.

| # | Test | Expected |
|---|------|----------|
| 5.1 | Agent with no grants (fresh, or an unrecognized import) | Only safe built-ins; no workspace, no shell reach |
| 5.2 | Grant workspace to agent A at runtime | A's next turn reads and writes the workspace — no restart |
| 5.3 | Revoke A's workspace grant | Refused at A's next capability check — effective at once |
| 5.4 | Corrupt the identity row in an agent's database | The agent loses its grants, never the boundary |
| 5.5 | Approve an import, grant workspace, export, import elsewhere | The new import starts with no grants — grants never travel |

## T6 — Plugins removed, MCP only (§5, phase 5)

| # | Test | Expected |
|---|------|----------|
| 6.1 | Boot with a legacy `[plugins] user_dir` | No plugin discovery; logged as removed |
| 6.2 | An `[[mcp.server]]` stdio server | Spawns, supervised, tools registered |
| 6.3 | The `shell` builtin under its tool grant | Unchanged |
| 6.4 | Plugin install/reload/health surfaces | Gone or refuse cleanly: `nine plugins` is list-only, `plugins reload`/`plugin install` CLI cases print a removal notice, and the `/tools/plugins/reload` and `/tools/plugin/install` HTTP endpoints are gone |

## T7 — Loop blobs in the agent database (§2, phase 9)

The loop runtime is agent state: a content-addressed wasm blob in the agent's own
database, extracted to a daemon-managed cache (hash re-verified on every
extraction), refused on a host-ABI mismatch, adopted under probation with the
previous loop as the rollback floor. The surface is `agent_loop_get` /
`agent_loop_adopt` / `agent_loop_rollback` on the wire, `GET/PUT
/agents/{id}/loop` and `POST /agents/{id}/loop/rollback` over REST, and the
Builder's loop view. A sub-agent runs under its parent agent's loop (§6b).

| # | Test | Expected |
|---|------|----------|
| 7.1 | A new agent on a build with a bundled module | Provisioned with the stock blob, active, provenance "daemon build"; a build without one provisions nothing and the run-time default applies |
| 7.2 | Adopt a loop (Builder or REST) | Probation first; a passing first run promotes it, a failing one rolls the agent back and the operator feed says so; the previous loop is retained |
| 7.3 | A loop declaring capabilities the agent does not hold | The declarations are shown at adoption — the operator's review; they are a declaration, never a grant |
| 7.4 | Host-ABI mismatch (adopt with a foreign `host_abi`, or simulate a daemon upgrade) | Refused at adoption and a hard error at run time, naming both versions; no silent adaptation |
| 7.5 | Export an agent with a custom loop, import elsewhere | The blob travels inside `agent.db` — nothing executes on import; it surfaces with its provenance when the import is approved |
| 7.6 | Corrupt a blob in an agent database | The hash verification on extraction refuses it, naming the blob |
| 7.7 | Long-run soak (the design's own gate for the JS toolchain, phase 10) | A multi-hour live-mode run holds memory flat — QuickJS reference counting leaks cycles if it fails |

## T7b — The loop language (§2, phase 10)

The loop's language half: a loop is JavaScript against the host-interface
SDK (`loops/stock-loop.js`), compiled with the one Javy toolchain — a
daemon-side service, never client-side, never agent-run. The sources are agent
state (`loop_sources`); the model faces `loop_get`/`loop_write`; the Builder
gains the templated path; the toolchain is also an MCP server.

| # | Test | Expected |
|---|------|----------|
| 7.8 | `loop_write` (model tool) with a declaration the agent holds | Compiles, records the source, adopts into probation; provenance author = the agent, toolchain = the javy version |
| 7.9 | `loop_write` with a declaration the agent does not hold | Refused with the capability_request path; nothing written — no blob, no probation |
| 7.10 | Authoring with the toolchain absent | A clear refusal naming NINE_JAVY_BIN; blob adoption (a pre-built wasm) still works |
| 7.11 | `nine mcp javy` as an `[[mcp.server]]` | `loop_compile` returns `{wasm_base64, sha256, host_abi, toolchain}`; `loop_sdk` returns the stock loop source |
| 7.12 | Builder "Edit source" | The textarea prefills with the current loop's source (or the stock loop); compile & adopt enters probation; the declarations ride beside it |
| 7.13 | `agent_loop_get` after authoring | Carries `source_sha256` and `source_text` |

What remains of §2 for the hardware pass: the long-run soak of 7.7
with a live Javy build — everything else in this plan is implemented.

## T8 — The journal splits by origin (§6a, phase 7)

Agent events are stored in the agent's own database; daemon events (operator
notifications, daemon lifecycle) in the registry. Seqs are assigned
daemon-wide from one registry counter, so the merged journal — the wire's
`journal_follow` and its single `after` cursor (R-PROTO.15), the
subscribers, trace and replay — keeps one total order across files.

| # | Test | Expected |
|---|------|----------|
| 8.1 | Run a turn in agent A's session | The session's events are in A's own database (`agents/<id>.db`), not the registry's journal |
| 8.2 | `journal_follow` / web UI `/events` while two agents run | Both agents' events stream in one seq order, no duplicates, no gaps reused |
| 8.3 | A board or process transition | Journals into the acting agent's database; `nine trace` and the merged reads still surface it |
| 8.4 | `nine trace <session>` / `nine replay` with the daemon down | Resolves the session's agent database and prints the full journal (the CLI opens the registry plus every agent db read-only) |
| 8.5 | Boot on pre-§6a data | The migration moves the registry's legacy journal rows to their agents, keeps daemon rows in place, and primes the seq counter above the highest moved seq; a re-boot moves nothing again |
| 8.6 | Operator notification, instance naming | Journaled in the registry (daemon events), still visible on the merged feed |

## T9 — The Builder's grants view (§2d, phase 8)

The per-agent grants surface in the Builder: held grants beside what the agent
declares, pending requests one click from resolution, revoke effective at once,
and the import review screen. The REST surface is `POST /agents/{id}/grants`
with `{"action": "grant"|"deny"|"revoke"}` (the same action `nine grants
workspace` applies); the request-based decision verb is unchanged.

| # | Test | Expected |
|---|------|----------|
| 9.1 | The grants view on a native agent | Shows the workspace grant with its source (default baseline or approved) and reach; Grant/Deny/Revoke apply at once — no restart |
| 9.2 | Revoke the operator's workspace grant | The agent falls back to the baseline (shared); revoke of a baseline row is refused |
| 9.3 | A pending capability request from the agent | Queues in the view; Approve/Refuse settle it over the request-based decision verb |
| 9.4 | Import an agent, open its grants view | No grants held; the view is the review screen — approve the import, then grant what is chosen |
| 9.5 | Grant from the view, export the agent, import elsewhere | The new import starts with no grants — grants never travel (T5.5 through the UI) |
| 9.6 | Declarations beside grants | The loop's declared capabilities appear beside the grants once loops exist (§2); until then the view shows held grants and requests only |

## Cross-cutting regressions (after every phase)

| # | Check |
|---|------|
| R.1 | `npm test` green on hardware |
| R.2 | `nine trace` and journal follow still stream — the journal is split by origin since phase 7, merged on the daemon-wide seq |
| R.3 | Backup/restore round-trip: the `VACUUM INTO` snapshot set opens cleanly |
| R.4 | Web UI Builder: agents list, compose, run unchanged |
| R.5 | An older CLI still talks to the new daemon — added fields are optional; refusals are new `error` replies, not protocol breaks |
| R.6 | Boot reconcile opens every agent database once — note boot time with a large roster (100+ agents) and LRU behavior after |

## Limits

- T3's boardworker claim resolves through the session index; a worker whose
  agent store is not yet open falls back to the registry's legacy board until
  the store opens (the session's creation opens it in practice).
- T3's operator list merges open agent stores plus the registry's legacy rows;
  a store closed by the LRU cap drops out of the merged view until reopened.
- T4's process ownership resolves through the session index, then the goal's
  location; a goal process whose agent store is closed by the LRU cap seats in
  the default agent's database until the store reopens (the creating session
  keeps it open in practice). The boot migration carries the registry's legacy
  rows to their owners once and clears the copies, so no row fires twice.
- The journal split (§6a, phase 7): a journal write whose agent id resolves to
  an agent store that is not open lands in the registry for that write (still
  visible to every merged read) and its store is opened for the next one.
  Sub-agent trajectories journal under their own ids; until §6b's containment
  lands, ids the router cannot resolve stay in the registry.
