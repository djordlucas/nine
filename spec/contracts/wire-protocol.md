# Contract — wire protocol (daemon ↔ client)

**Status:** Built · **Depends on:** nothing (shared package) · **Used by:** daemon, CLI, API server

The protocol package defines the messages exchanged between the daemon and any client.
It depends on neither the daemon nor the client, so client code never pulls in the
runtime. Messages are **newline-delimited JSON** over an `AF_UNIX` stream socket: one
JSON object per line.

---

## R-PROTO.1 — envelope

There is a single flat envelope type, `Msg`. Every message — request or event — is one
`Msg`. Implementations **MUST** use one flat object with a `type` discriminator and
omit-empty fields, not a tagged union per direction.

The discriminator is a **named string type** (`MsgType`) with one declared constant per
message, not a bare string. This is a source-level requirement with **no wire effect** —
a `MsgType` encodes and decodes as the same JSON string — and a conforming implementation
in a language without named string types satisfies it with whatever its equivalent is
(an enum, a symbol) or with plain constants.

The intent is that no message name is written as a literal outside the constant
declarations. Note what this does **not** buy in Go: an untyped constant converts
implicitly, so `msg.Type == "typo"` still compiles, and a declared constant that is never
added to the dispatch switch is not a compile error either. Those gaps are closed by
test, not by the type — see R-PROTO.9.

**The flat envelope is the wire, not the programming model.** R-PROTO.12 requires the
daemon to decode it into a per-message struct before dispatching, so handlers program
against a type carrying only their own fields. That is a source-level shape and changes
nothing here: a decoded request marshals back to exactly this flat object.

```schema
Msg {
  type              string   // discriminator; required
  agent_id          string   // session this message concerns
  text              string   // free text / JSON payload depending on type
  id                string
  name              string
  instance_name     string   // ok/conversation_id + set_instance_name: the daemon's display name
  tool_name         string
  tool_display_name string   // UI only — see R-PROTO.6
  tool_input        json     // raw JSON args
  tool_output       string
  ts                int64    // unix millis
  context_used      int
  context_budget    int
  sub_agent_id      string
  status            string   // sub_agent_end: "done" | "failed" | "timed_out"
  role              string   // ok/conversation_id: session's role; sub_agent_*: sub-agent's leaf role
  llm_call_n        int      // thinking: 1-based LLM call count within the turn
  think             bool     // thinking: this call streams reasoning (thinking_chunk)
  replay_events     []Msg    // attach response only
  pending_response  string   // attach response only
  history           []Msg    // attach response only: the transcript
  limit             int      // process_show: recent activity lines to return
  turn              int      // session_events: 0 every turn, N turn N, -1 the latest;
                             // history entries (attach, session_history): the entry's turn
}
```

---

## R-PROTO.2 — client → daemon messages

| `type` | Fields | Meaning |
|--------|--------|---------|
| `new_conversation` | (`interactive` flag, see hitl) | create a conversation; daemon assigns an ID |
| `attach` | `agent_id` | reconnect to an existing session |
| `user_turn` | `agent_id`, `text`, (`force_think` flag) | send a user message (one turn); `force_think` forces reasoning for this turn (`/think`) |
| `set_plan_mode` | `agent_id`, `text` = `off` \| `plan-only` \| `always` | change a session's reasoning mode live, no restart |
| `status` | — | request daemon status |
| `config` | — | request the configuration the daemon runs with, as redacted TOML |
| `self_model` | — | request the self-model: the `self/` keys every turn's self-model block carries |
| `memory_list` | — | the key-value memory's keys, each with its size and when it last changed |
| `memory_get` | `text` = key (**required**) | one key of the key-value memory with its value |
| `context` | `agent_id` | request a session's assembled-context breakdown, **no LLM call** |
| `list_goals` | — | request goal list |
| `list_workflows` | — | request workflow list |
| `list_tools` | — | request all tools grouped by plugin |
| `workflow_stop` | `text` = workflow ID | live-cancel a workflow |
| `workflow_fail` | `text` = ID or `--all` | post-mortem fail |
| `session_stop` | `agent_id`, or `text` = `--all` | terminate a session (stop its worker + delete its persisted state) |
| `session_rename` | `agent_id`, `name` (both **required**) | give a conversation a display name: one line of at most 80 characters, trimmed. It persists across restarts and replaces the name inferred from the first message |
| `session_delete` | `agent_id` (**required**; no `--all`) | erase a session: the conversation and every row keyed to it |
| `sessions_list` | — | the session roster |
| `plugin_call` | `tool_name`, `tool_input` | invoke a tool directly, **bypassing the LLM** |
| `plugins_list` | — | request the plugin roster (built-in + user, with skip reasons) |
| `tools_list` | — | stub: answers an empty roster (the sandboxed tier is removed, adr/modular_nine.md 9.10) |
| `tools_reload` | — | stub: answers an error naming the removal |
| `tool_delete` | `tool_name` (**required**) | delete a tool Nine wrote, and its standing run; a shipped, operator-installed or unknown tool is refused with the reason |
| `process_list` | — | the process roster |
| `process_show` | `agent_id` = process id (**required**), (`limit`) | one process with up to `limit` lines of recent activity (default 20) |
| `process_control` | `agent_id` = process id, `text` = `start` \| `stop` (both **required**) | start or stop a process as the operator, who may start any; a start is refused at `[processes] max_running` |
| `process_update` | `agent_id` = process id, `text` = JSON `{ (tool), (args), (every), (schedule) }` (both **required**) | edit what a declared process runs (§2b of adr/agent-db-consolidation.md): the agent database owns the definition once the block has seeded it, so this lands there through the process backend; run state and history are kept, an args change restarts the cycle |
| `process_send` | `agent_id` = process id, `text` = message (both **required**) | give a running live process the operator's message as its next trigger, labelled `[From the operator: …]`; refused when it cannot take it now |
| `grants_list` | — | the generated tier's capability ceiling and the requests to widen it |
| `grants_decide` | `request_id`, `text` | settle a capability request (`approve`/`deny`) or revoke a grant (`revoke`). Both fields are required: a decision with no id, or an id with no verb, **MUST NOT** resolve to a default. With `agent_id` set, the action is a per-agent grant decision instead (adr/agent-db-consolidation.md §7a): `grant`/`deny`/`revoke` the named agent's `workspace` capability (§4), and the request id is ignored |
| `list_skills` | — | the skill catalog, without bodies |
| `skill_get` | `text` = skill name (**required**) | one skill with its body |
| `skill_create` | `text` = JSON `{name, description, tags, content}` (**required**) | write a new skill into the catalog — operator-only, never an agent tool (adr/agents-concept.md A8, Q23); a name owned by a builtin or user source file is refused |
| `skill_update` | `id` = skill name, `text` = JSON patch (both **required**) | change a skill's `description` / `tags` / `content`; same ownership rules as `skill_create` |
| `skill_delete` | `id` = skill name (**required**) | remove one skill from the catalog; source-owned (builtin/user) skills are refused |
| `memory_set` | `text` = JSON `{key, value}` (**required**) | write one key of the key-value memory — operator-only over REST (A8), the same store row the model's `memory_set` tool writes in a turn |
| `memory_delete` | `text` = key (**required**) | remove one key of the key-value memory |
| `backup` | (`text` = `workspace`) | write a snapshot of every database — the registry plus each agent's own db (`nine.db`, `agents/<id>.db`) — with the workspace when asked, to a temporary file |
| `workspace` | `text` = `list` \| `read` \| `write` \| `delete` (**required**), `tool_input` = JSON `WorkspaceArgs { path, content, if_version }` | a workspace file operation as the operator. Paths resolve inside the workspace root, links included; `.nine/` is refused. A replaced or deleted file **MUST** go to the trash. With `if_version`, a write or delete of a file at another version **MUST** fail. |
| `database` | `text` = `tables` \| `rows` \| `insert` \| `update` \| `delete` \| `run` (**required**), `tool_input` = JSON `DatabaseArgs { table, offset, limit, rowid, values, sql, args }` | a database operation as the operator, under the database policy; never the store. Writes are journaled as `sql_write` under `operator`. |
| `goal_create` | `text` = description (**required**), (`id` = parent goal) | create a goal as the operator; a top-level goal gets a pursue session (R-PROTO.13) |
| `goal_delete` | `text` = goal ID (**required**) | delete a goal and its sub-goals and stop its pursue session (R-PROTO.13) |
| `goal_set_status` | `id` = goal ID, `text` = status (both **required**) | set a goal's status as the operator (R-PROTO.13) |
| `session_history` | `agent_id` (**required**) | a session's whole transcript from the journal, every turn; does **not** attach |
| `session_events` | `agent_id` (**required**), (`turn`) | a session's raw journal: every turn (`turn` 0), turn N, or the latest (`-1`) |
| `watch` | `agent_id` (**required**) | follow a session's events on this connection until it closes (R-PROTO.14) |
| `turn_cancel` | `agent_id` (**required**) | cancel the turn the session is running; the session stays (R-PROTO.16) |
| `journal_follow` | (`after`), (`limit`) | follow the whole journal on this connection until it closes, after `seq` `after`; with none, from now with up to `limit` earlier events (R-PROTO.15) |
| `list_human_requests` | — | the `ask_human` questions still waiting for an answer |
| `agent_list` | — | the stored agent definitions (adr/agents-concept.md A5) |
| `agent_get` | `id` = agent id (**required**) | one agent definition with its current version |
| `agent_create` | `text` = JSON `AgentDefinition` (**required**) | create a stored agent; `name` required, `skills` a JSON array of strings |
| `agent_update` | `id` = agent id, `text` = JSON patch (both **required**) | change fields of one agent (`name`/`role`/`skills`/`self_model`/`reflection`); bumps the version and records it |
| `agent_delete` | `id` = agent id (**required**) | delete one agent and its version history |
| `agent_run` | `id` = agent id (**required**), (`interactive` flag) | start a conversation from the agent — its role names the conversation's role; the reply carries the conversation id; a staged (imported, unapproved) agent is refused |
| `agent_export` | `id` = agent id (**required**) | export the agent as a bundle tar: an `agent.json` manifest plus the agent's own database as `agent.db`, snapshotted through the online backup (`VACUUM INTO`) with its sha256 and size recorded in the manifest |
| `agent_import` | `text` = JSON `AgentImportRequest { tar_base64 }` (**required**) | import a bundle; the manifest and the `agent.db` blob are validated against the recorded hash and size (§8 of adr/agent-db-consolidation.md), the whole database is loaded as the staged agent's file — nothing in it executes — and the agent is journaled, runnable only after `agent_approve` |
| `agent_approve` | `id` = agent id (**required**) | approve a staged agent (staged → active), journaled; for an imported database this adopts it: the roster ID is written into the file and its history and sessions are re-keyed to it (§7a) |
| `agent_loop_get` | `id` = agent id (**required**) | the agent's current loop (§2 of adr/agent-db-consolidation.md): the content-addressed blob's provenance, capability declarations, host ABI and adoption state; the bytes stay in the agent's database |
| `agent_loop_adopt` | `id` = agent id, `text` = JSON `{ blob_base64, host_abi, (format, capabilities, source, author, origin_hash, toolchain) }` (both **required**) | record a new loop and enter probation: the daemon hashes the content itself, refuses a host-ABI mismatch outright, and the previous loop becomes the rollback target; the first run settles probation (pass promotes, failure rolls back) |
| `agent_loop_rollback` | `id` = agent id (**required**) | roll the agent back to the loop its adoption displaced; refused when there is none |
| `agent_loop_write` | `id` = agent id, `text` = JSON `{ source, (capabilities, format) }` (both **required**) | author a loop from JavaScript source (§2's language half): the source is recorded in the agent's database, the daemon-side Javy toolchain compiles it — never client-side, never an agent-run compiler — and the blob is adopted into probation with the source's hash as provenance; this operator path is the review of the declarations |
| `agent_worker_register` | `agent_id`, `pid` (both **required**), (`role`, `parent_id`) | an `nine agent-worker` child process announces itself on the daemon socket; the connection is bound to `agent_id`, the pid recorded for the boot sweep, and a per-child role-scoped dispatcher built; re-registering an agent id rebinds it cleanly (the previous connection loses the binding); `parent_id` (the spawning session) owns any approval gates the child raises (adr/agent-processes.md) |
| `worker_event` | `event` = JSON `Msg` (**required**) | append one progress/journal event from an agent-worker child; `agent_id` is forced from the connection binding, never taken from the payload |
| `worker_result` | `id` = board task id (**required**), `text` = result, `status` = `done` \| `failed` \| `timed_out` | an agent-worker child's final answer; the daemon completes the board task and notifies the spawner |
| `worker_token` | `agent_id` (**required**), (`role`, `timeout_seconds` = ttl) | mint a scoped, short-lived bearer token for API access (adr/agent-processes.md Q5); only a registered `agent_worker_register` connection may mint, and only for its own bound `agent_id` with the role it registered under; ttl defaults to 1h and is capped at 24h; the raw token is returned once, only its sha256 is stored |
| `worker_token_validate` | `text` = raw token (**required**) | daemon-side check used by the API bearer auth; reply `text` = JSON `{agent_id, role}` when live, else `error` |
| `worker_ask` | `question` (**required**), (`options`, `parent_id`) | an agent-worker child raises a human question; answered with `ok`, then the resolution arrives as `worker_answer` on the same connection (adr/agent-processes.md P2) |
| `index_turn` | `agent_id`, `text` = JSON `{seq, result}` (both **required**), (`token`) | hand one completed turn to the daemon-side related-session indexer (adr/agent-processes.md P4); `agent_id` is the SUBJECT session being indexed (the indexer child forwards other agents’ turns), authorized by a registered worker connection or live scoped worker token only |
| `supervisor_event` | `agent_id`, `after` = journal seq, `text` = JSON `{kind, payload}` (**required**) | a `nine supervisor-worker` child (adr/agent-processes.md P4) forwards one journaled `supervisor` event so the reaction runs daemon-side (store stays single-owner, R-SUP.6); the unix socket is the trust boundary, so no worker binding is required; the daemon replies `ok` after handling, and redelivery dedups on the seq |

`plugin_call` (R-PROTO.5) is the only way to reach a tool without an agent loop; the CLI
uses it for `nine workflow fail` when the daemon is up and for diagnostics.

---

## R-PROTO.3 — daemon → client messages

**Lifecycle / results:**

| `type` | Fields | Meaning |
|--------|--------|---------|
| `conversation_id` | `id`, `role`, `instance_name` | conversation created; `role` is the session's resolved role, `instance_name` the daemon's display name |
| `ok` | `agent_id`, `role`, `instance_name`, `replay_events`, `pending_response` | attach succeeded (+ replay snapshot); `role` is the session's resolved role, `instance_name` the daemon's display name |
| `response` | `agent_id`, `text` | the assistant's final answer |
| `done` | `agent_id` | turn complete |
| `error` | `text` | failure |
| `status` / `list_*` | `text` = JSON payload | the requested read (StatusInfo / array) |
| `plugins_list` | `text` = JSON `[]PluginStatus` | the plugin roster (each: `name`, `source`, `loaded`, `tools`, `error`) — the user-plugin verbs are removed (adr/agent-db-consolidation.md §5) |
| `tools_list` / `tools_reload` | `text` = JSON `[]` / an error | stubs; see R-PROTO.4a |
| `grants_list` | `text` = JSON `CapabilityState` | grants in force, each with its `source` and `agent_id` (per-agent grants, adr/agent-db-consolidation.md §7a), plus every capability request and its status (plugin.md) |
| `grants_decide` | `text` = a sentence | what the decision did, including whether it took effect without a restart |
| `tool_delete` | `text` = a sentence | the tool deleted |
| `process_list` / `process_show` | `text` = JSON `[]ProcessInfo` / `ProcessInfo` | id, tool, mode, state, `stopped_by`, trigger, session, goal, pipe, budget use and reset, failures, recent activity (show only) |
| `process_control` / `process_send` | `text` = a sentence | what was done (or `error` naming the reason: an unknown id says `no such process`) |
| `config` | `text` = TOML | the file, then the `NINE_*` overrides, with only what is set; every credential (a key, token, secret or password, and an MCP server's env and headers) reads `(set, hidden)` |
| `memory_list` | `text` = JSON `[]MemoryEntry` | `{ key, bytes, updated_at }`, sorted by key |
| `memory_get` | `text` = JSON `MemoryValue` | `{ key, value }` (or `error` naming a missing key) |
| `self_model` | `text` = JSON `[]SelfModelEntry` | `{ key, value }` for `self/identity`, `self/persona`, `self/capabilities`, `self/learned`, in that order; a key never written is left out |
| `context` | `text` = JSON `ninectx.Report` | per-section token breakdown + assembled prompt/messages |
| `workflow_stop` / `workflow_fail` | `text` = `"stopped"` / `"failed"` | operator-command result |
| `session_stop` | `text` = human-readable outcome (`stopped <id>`, `stopped N session(s)`) | terminate result (or `error` when the id is unknown) |
| `session_rename` | `agent_id`, `name` | the conversation and the name it now has (or `error` when the name is empty, too long or more than one line, or the conversation is unknown) |
| `session_delete` | `text` = what was removed, by count | erase result (or `error` when the id is unknown) |
| `sessions_list` | `text` = JSON `[]SessionInfo` | roster: id, name, status, age, events, protected, attached |
| `set_plan_mode` | `text` = `"plan mode: <mode>"` | mode change acknowledged (or `error` on an unknown mode) |
| `list_skills` | `text` = JSON `{"skills": []SkillInfo}` | `SkillInfo { name, description, tags, source }`; `source` is `builtin`, `user` or `agent` |
| `skill_get` | `text` = JSON `SkillDetail` | `SkillInfo` plus `content`, the skill's Markdown body; an unknown name is `error` "… not found" |
| `skill_create` / `skill_update` | `text` = JSON `SkillDetail` | the skill as stored after the write; refusals are `error` (source-owned or unknown name, empty name, empty patch) |
| `skill_delete` / `memory_set` / `memory_delete` | `text` = a sentence | what was done (or `error` naming the reason) |
| `workspace` | `text` = JSON | `WorkspaceListing { path, entries }` for `list`, `WorkspaceFile` (an entry with `content`, base64) for `read`, `WorkspaceEntry { name, path, dir, bytes, modified, version, trashed }` for `write` and `delete`. A missing path is `error` "not found: …"; a stale version "… the file changed since it was read" |
| `database` | `text` = JSON | `{"tables": []Table}` for `tables`; a page `{ table, columns, rowids, rows, total, offset }` for `rows`; `{ columns, rows, truncated, write, changes, last_insert_rowid }` otherwise. An unknown table is `error` "table not found: …" |
| `backup` | `text` = JSON `BackupResult` | `{ path, name, bytes, files, skipped }`: a temporary file in a `nine-backup-*` directory, which the caller streams and removes with the directory; one left over an hour is swept by the next backup |
| `goal_create` | `text` = JSON `GoalCreateResult` | `{ goal, pursue_session }`: the stored goal and `spawned` \| `limit_reached` \| `none` (sub-goal) |
| `goal_delete` | `text` = JSON `GoalDeleteResult` | `{ deleted []string, session_stopped bool }`: every goal id removed, goal first |
| `goal_set_status` | `text` = JSON goal | the goal as stored after the change |
| `session_history` | `text` = JSON `[]Msg` | `history_user`, `tool_start`, `tool_end`, `sub_agent_start`, `sub_agent_end`, `response`, `history_error`, in order, each with `ts` and `turn`. `history_error` is a turn that ended in an error instead of a reply, with the error in `text`; it is a transcript entry, not an `error` |
| `session_events` | `text` = JSON `[]JournalEvent` | `{ seq, agent_id, turn, span_id, parent_span_id, type, ts, payload }` ([`event-journal.md`](event-journal.md)) |
| `watch` | `agent_id` | watch accepted; the session's events follow (R-PROTO.14) |
| `turn_cancel` | `text` = `cancelled` \| `idle` | a running turn was cancelled, or the session was idle (or `error` when the session is unknown) |
| `journal_follow` | `after`, (`status` = `reset`) | follow accepted, starting after `after`; then one per batch with `text` = JSON `[]JournalEvent` (R-PROTO.15) |
| `list_human_requests` | `text` = JSON `[]PendingQuestion` | `{ id, agent_id, question, options, created_at, expires_at }`, oldest first; one past its deadline is left out |
| `agent_list` | `text` = JSON `[]Agent` | every stored agent: `{ id, version, definition, created_at, updated_at }`, oldest first |
| `agent_get` / `agent_create` / `agent_update` | `text` = JSON `Agent` | the one agent (or `error` "… not found" for get/update/delete) |
| `agent_delete` | `text` = `deleted <id>` | deletion result (or `error` "… not found") |
| `agent_run` | `text` = JSON `AgentRunResult` | `{ agent_id, conversation_id, role }`: the conversation started from the agent and its resolved role |
| `agent_export` | `text` = JSON `AgentExportResult` | `{ filename, tar_base64 }`: the bundle tar, base64 |
| `agent_import` | `text` = JSON `Agent` | the imported agent, staged (or `error` on a bad bundle / unknown role) |
| `agent_approve` | `text` = JSON `Agent` | the approved agent, active (or `error` "… not found") |
| `agent_loop_get` | `text` = JSON `AgentLoop` | `{ sha256, size, format, host_abi, capabilities, source, author, origin_hash, toolchain, created_at, status, rollback_to }` (or `error` "… holds no loop") |
| `agent_loop_adopt` / `agent_loop_rollback` / `agent_loop_write` | `text` = plain outcome | what the action did, and the probation rule for an adoption |
| `agent_loop_get` (source) | | `agent_loop_get` also carries `source_sha256` and `source_text` when the loop was authored from JavaScript — the Builder edits it the way it edits a skill |
| `worker_task` | `agent_id`, `id` = board task id, `system` = assembled system prompt, `text` = task, `role` | one run delivered to a registered agent-worker child (adr/agent-processes.md); register/event/result are answered with `ok` |
| `worker_answer` | `answer`, (`request_id`) | resolves a `worker_answer`'s ask: the human's answer text |

**Streaming progress** (emitted during a turn, before `response`+`done`):

| `type` | Fields | Meaning |
|--------|--------|---------|
| `thinking` | `llm_call_n`, `think` | a new LLM round-trip started within this turn; `think` reports whether it will stream `thinking_chunk` |
| `stage` | `text` | the turn entered a named waiting phase; empty `text` clears it |
| `plan_start` | — | the no-tool request-analysis (planning) pass began (thinking-degraded models) |
| `plan_end` | — | the request-analysis pass finished |
| `notice` | `text` | a session-level notice (e.g. native thinking unavailable, planning pass used; context usage crossed the trim threshold) |
| `set_instance_name` | `instance_name` | the daemon's display name resolved or changed (e.g. async naming completed); broadcast to active sessions, optional — clients that don't recognise it **MUST** ignore it |
| `context_update` | `context_used`, `context_budget` | context assembled |
| `tool_start` | `tool_name`, `tool_display_name`, `tool_input`, `ts` | tool call started |
| `tool_end` | `+ tool_output` | tool call finished |
| `response_chunk` | `text` | a streamed text token |
| `thinking_chunk` | `text` | a streamed reasoning ("thinking") token; ephemeral, never journaled |
| `sub_agent_start` | `sub_agent_id`, `text` (task), `role`, `ts` | a sub-agent spawned; `role` is its resolved leaf role, for display |
| `sub_agent_end` | `+ status` | a sub-agent finished (`done`/`failed`/`timed_out`); carries `role` too |
| `human_input_required` | `request_id`, `question`, `options`, `timeout_seconds`, `origin` | the turn is blocked on a human ([`hitl.md`](hitl.md) R-HITL.6); `agent_id` is the **owning** session even when a sub-agent is the asker, and `origin` attributes it to that sub-agent (absent when the session itself asks) |

A conforming daemon **MUST** emit `thinking`/`context_update`/`tool_*`/`response_chunk`
during a turn and **MUST** terminate every turn with `response` then `done` (or
`error`). `thinking_chunk` is emitted only when the configured provider surfaces
extended thinking (`[llm] thinking`, Ollama-only today); clients that don't
recognise it **MUST** ignore it. `thinking.think` is false both when the policy declines
to think and when the model cannot, so a client **MUST NOT** promise the user reasoning it
will never receive. `plan_start`/`plan_end` bracket the request-analysis pass and appear
only on thinking-degraded turns; `notice` is informational and session-level. `stage`
names the phases of a turn that precede any model output — memory recall, context
assembly, a queue wait, waiting on the first token — so a client need not render dead
air; its labels are display text and a client **MUST NOT** branch on them. All four are
optional — clients that don't recognise them **MUST** ignore them. The `role` on
`sub_agent_start`/`sub_agent_end` is likewise a display affordance (the sub-agent's
resolved leaf role); it never reaches the LLM and a client **MUST NOT** branch on it.

---

## R-PROTO.4 — read payloads

`status` returns `StatusInfo` JSON-encoded in `text`:

```schema
StatusInfo { agents []AgentInfo, sub_agents []SubAgentInfo, plugins []string, uptime string,
             max_running int }  // max_running: [processes] max_running in force
AgentInfo  { id string, name string, role string, plan_mode string }  // plan_mode: off | plan-only | always
SubAgentInfo { id string, description string, role string }  // role: the sub-agent's resolved leaf role
```

`list_tools` returns `[]ToolSummary{ plugin, name, description, input_schema }`;
`input_schema` is the tool's JSON Schema as it declares it, and is optional. The `list_*` reads are
thin proxies over the store (the daemon does not interpret the data; see I4 — these are
daemon-private reads exposed only as protocol queries, never as agent tools).

`plugins_list` returns `[]PluginStatus` JSON-encoded in `text`:

```schema
PluginStatus { name string, source string, loaded bool, tools []string, error string,
               disabled bool }
// source: builtin | user. A skipped user plugin has loaded=false and error set.
// disabled=true marks a plugin switched off in [plugins].disabled (plugin.md
// R-PLUG.14) rather than one that failed — a decision, not a fault. Additive and
// optional; a client that does not know it sees an unloaded plugin with a reason.
```

`plugins_reload` re-scans `[plugins].user_dir` (stopping and restarting only user
plugins) before returning the resulting roster; both are operator reads/actions,
never agent tools. `plugin_install` answers the same roster shape after landing and
loading the submitted files, or `error` with the refusal reason (unsafe path, missing
or duplicate manifest, disabled name, existing file, failed MCP handshake, tool
collision).

The operator-only write verbs (adr/agents-concept.md A8, Q23) — `skill_create` /
`skill_update` / `skill_delete`, `memory_set` / `memory_delete`, and the `agent_*`
verbs above — reach the same store rows the model's own tools write; one store, two
front doors. They are dispatched only for operator connections, never as agent tools,
and the daemon enforces source ownership: builtin and user skills are read-only to
them (`error` naming the owner).

### R-PROTO.4a — sandboxed tool roster — removed

`tools_list` answers an empty roster and `tools_reload` answers an error: the
sandboxed tier is removed (adr/modular_nine.md 9.10). The wire messages stay so
older clients get an answer rather than a dropped connection. `tool_delete`,
`tool_versions` and `tool_restore` likewise answer with the removal.

## R-PROTO.5 — `plugin_call` bypasses the LLM

`plugin_call` **MUST** invoke the named tool directly through the dispatcher/manager and
return its output, with no agent loop, no context assembly, and no LLM call. It is the
mechanism behind daemon-down operator commands and direct tooling.

Its reach **MUST** match what `list_tools` advertises: the core-intercepted store tools
(`memory_*`, `file_*`, `skill_*`, `doc_*` — see [`plugin.md`](plugin.md) R-PLUG.5) are
listed under the `core` plugin but served in-process, so the daemon resolves the name
against the core dispatcher first and only then against the plugin roster. A tool the
client can *see* but not *call* is a contract violation — it is what once broke a
client's skill and memory listings. The delegation tools (`run_agent`, `workflow_*`, `goal_*`) are the
one exception: they need a live session to spawn into, so they are registered per loop and
are not reachable this way.

---

## R-PROTO.6 — display names never reach the LLM (I8)

`tool_display_name` is a UI affordance carried to the client only. The canonical
`tool_name` is what the model sees and calls. An implementation **MUST NOT** send display
names into LLM context.

---

## R-PROTO.7 — `EnsureDaemon` and auto-start

The client entry point **MUST** transparently auto-start the daemon if the socket is
dead, then connect:

1. Try to dial the configured socket. If it connects, use it.
2. Otherwise, start the daemon (the reference impl re-execs the same binary into a
   daemon mode), wait for the socket to become connectable (bounded retry), then dial.

The same `nine` binary is therefore both client and daemon. Closing a client never stops
the daemon (G1).

---

## R-PROTO.8 — connection & concurrency

- The daemon accepts connections in a loop, handling **each connection concurrently and
  independently**, reading newline-delimited `Msg`s.
- During a `user_turn`, the connection handler registers a progress callback and forwards
  whichever arrives first — a progress event (from a bounded buffer, cap **256**) or the
  final response — to the client, as events arrive.
- Multiple clients **MAY** attach to the same session; each gets the live stream and, on
  attach, a replay snapshot (see [`agent-worker.md`](agent-worker.md) R-WORK.6).

- A `watch` connection is one-way after its acknowledgement (R-PROTO.14).
- A message, in either direction, is at most **64 MiB** on one line
  (`protocol.MaxLineBytes`). Both ends **MUST** size their line readers for it: a
  journal or transcript reply routinely exceeds a default 64 KiB scanner buffer, and
  past it the connection fails with "token too long".

---

## Reference symbols

`internal/protocol/protocol.go` (`Msg`, `ProgressEvent`, `StatusInfo`, constructors),
`internal/protocol/client.go` (`EnsureDaemon`, typed request methods),
`internal/runtime/daemon.go` (`handleConn`, `dispatch`).

---

## R-PROTO.9 — every client message type is dispatched

The daemon **MUST** route every message type a client is documented to send, and an
implementation **MUST** carry a check that this holds — the set of client-sendable types
and the set the dispatcher handles cannot be allowed to drift apart silently.

The reference keeps the first set as an exported value (`protocol.ClientMsgTypes`) and
sends each member to a running daemon, asserting the reply is not the dispatcher's
`unknown message type` error. The assertion is deliberately weak on semantics: a
validation error or "no such conversation" **passes**, because it proves the message
reached a handler. Only the default branch fails.

This is what makes the typed discriminator (R-PROTO.1) enforced rather than a
convention. Without it, a message type can be declared, documented, and sent by a client
while the daemon has no case for it, and nothing reports that until a user hits it.

---

## R-PROTO.10 — A reply echoes its request's type

Every request that expects an answer is answered with a message of **the same type**,
carrying the payload in `text` (JSON-encoded where structured). `status` answers
`status`, `list_goals` answers `list_goals`, and so on. The exceptions are the two
requests that create or join a session — `new_conversation` answers `conversation_id`
and `attach` answers `ok` — and `user_turn`, which streams progress and ends with
`response` then `done`. A failure answers `error` in every case.

A client **MUST** verify the type before reading the payload, and **MUST NOT** treat any
non-`error` reply as success.

The reason is that the failure is otherwise **silent**. Fields are `omitempty` and the
envelope is flat, so a reply of the wrong type decodes cleanly with an empty `text` — a
client that screened only for `error` would hand its caller a successful-looking zero
value. In the reference this had already happened: `Context` returned `("", nil)` for any
non-error reply, and `Status` failed with a JSON decode error naming neither the request
nor the mismatch. Both would surface to a user as blank output rather than as a fault,
and both are the kind of thing a version skew produces.

The reference centralizes the check in one `expectReply(reply, want)` used by every
reply-reading method, because the defect it replaced was precisely non-uniformity — two
methods checked, thirteen did not.

---

## R-PROTO.11 — required fields are checked on ingress

The envelope is flat and every field is `omitempty`, so which fields a given type
actually needs cannot be expressed in the schema. An implementation **MUST** carry that
as data — a table from message type to required fields — and check it **before routing**,
rejecting a message that cannot be served with an error naming **the type and the missing
field**.

Scope is **presence, not meaning**. Whether an agent id names a live session, or a mode
string is one of the legal modes, belongs to the handler that knows; this only rejects a
message no handler could serve.

The requirements **MUST** be derived from what handlers read, not from prose describing
the protocol — the prose is unverified by construction. Deriving them in the reference
found a real defect: `attach` tolerated an empty `agent_id`, and the resolver falls back
to a prefix match, where **every id has `""` as a prefix**. An empty agent id therefore
attached the client to whichever session the runtime's randomized map iteration yielded
first. Requiring the field turns an arbitrary outcome into a clear error.

A type with no requirements, and a type the dispatcher does not route, both pass — the
latter is R-PROTO.9's to report, and one fault should not be reported in two voices.

---

## R-PROTO.12 — requests decode to per-message types before dispatch

A daemon **MUST NOT** dispatch on the envelope. It **MUST** first decode an inbound client
message into a **per-message request type** carrying only the fields that message has, and
route on that.

The envelope is a union of every field any message might need — 29 in the reference — so
dispatching on it means each handler reaches into a shared bag and knows *by convention*
which fields its own message populates. That convention is unwritten, uncheckable, and the
reason the reference's own contributor guide carries a five-place lockstep checklist for
adding a message.

Decoding **MUST** also validate (R-PROTO.11) and **MUST** reject an unroutable type, so a
handler receives a request that is not merely typed but populated, and the router needs no
"unknown" branch.

This is a **source-level** requirement with **no wire effect**, exactly as R-PROTO.1's
named discriminator is. A decoded request marshals back to the same flat object it came
from, and an implementation in a language without sum types satisfies it with whatever it
has — a tagged record, a class per message, a match on a variant. What is forbidden is
handing every handler the union.

Requests that carry no fields of their own (the status and list/reload verbs) **MAY** share
a single type distinguished by the message name; there is only one shape between them, and
a type apiece would be names differing in nothing.

---

## R-PROTO.12a — a user_turn's outcome is marked

A `user_turn` settles one of three ways, and the reply **MUST** say which, in `status`:

| Outcome | Reply on the submitting connection |
|---------|-------------------------------------|
| The turn ran and replied | progress events, `response`, `done` |
| The turn ran and failed | progress events, then `error` with `status` `turn_failed` |
| The session was mid-turn, so the message was queued | one `notice` with `status` `queued`; nothing follows |

Without the marker the last two are ambiguous: a `notice` also arrives mid-turn, and an
`error` without `turn_failed` is a request refused before any turn ran (no such
session, a queue failure). A watcher (R-PROTO.14) receives a failed turn's `error` with
the same marker. The field is additive; a client that ignores it sees the messages it
always did.

---

## R-PROTO.13 — operator goal verbs

`goal_create`, `goal_delete` and `goal_set_status` are the operator's goal verbs, reached by the CLI and the
HTTP API through the socket. They are **not** the agent tool of the same name, and the
role gate on that tool (a role's `Delegates` flag) **MUST NOT** apply: it decides which
*agents* may start background work, and a socket client has the standing of an
`[[process]]` block in nine.toml.

| Verb | Rule |
|------|------|
| `goal_create`, no parent | records the goal with `parent_type` `operator` and spawns its pursue session; at the goal-session cap the goal is recorded and the reply says `limit_reached`. If the session fails to start the goal **MUST** be removed and the reply is `error` |
| `goal_create`, `id` = parent | the parent **MUST** exist (else `error` "… not found"); records the goal with `parent_type` `goal` and spawns no session |
| `goal_delete` | stops the pursue session and archives its plan **before** removing rows, so no turn writes to a goal being deleted; removes the goal and every descendant in one transaction; keeps the session's transcript and journal |
| `goal_delete` on a `config` goal | **MUST** be refused with an `error` whose text starts `conflict: ` (`protocol.ConflictPrefix`): nine.toml declares it, and the next boot would re-create it |
| `goal_set_status` | the status **MUST** be one of `active`, `paused`, `done`, `archived` and the goal **MUST** exist (else `error` "… not found"); nothing is written otherwise. On success the process runner is woken, so the goal's processes stop or restart without waiting for its tick |

---

## R-PROTO.14 — `watch` streams a session's turns

`watch` turns its connection into a one-way feed. The daemon replies `watch` (or `error`
when no such session exists — never an acknowledged watch on nothing), then writes, for
**every** turn the session runs while the connection is open — whoever started it, a
client or the session's own idle schedule — the turn's progress events (R-PROTO.3), then
`response` (or `error` with `agent_id`), then `done`.

| Rule | Detail |
|------|--------|
| Revives | a session that exists but is not loaded is revived from its checkpoint, as a turn addressed to it would be |
| Bounded | at most **1024** events queue per watcher; past that a slow watcher loses events rather than stalling the turn |
| Ends | when the client closes, the daemon shuts down, or the session stops — the last sends `error` "session stopped" first. The daemon closes the connection; it reads nothing more from it |
| Any number | each watcher is independent of the others and of the connection driving the turn, which still receives its own events per R-PROTO.8 |

---

## R-PROTO.15 — `journal_follow` streams the journal

`journal_follow` turns its connection into a one-way feed of the whole journal, every
session's events and the store's state changes ([`event-journal.md`](event-journal.md)
R-EVT.6, R-EVT.7). The daemon replies `journal_follow` with `after` set to where the feed
starts, then writes a `journal_follow` message per batch, `text` carrying the events.

| Rule | Detail |
|------|--------|
| Resume | `after` > 0 resumes after that `seq`; 0 starts from the latest, less up to `limit` (at most 1000) events |
| Reset | a position that cannot be honoured (R-EVT.7) is answered with `status` = `reset` and `after` = the latest. A client **MUST** treat what it built from earlier events as possibly incomplete |
| Batches | in `seq` order, each event once, at most 256 per message |
| Ends | when the client closes or the daemon shuts down. The daemon closes the connection; it reads nothing more from it |
| Any number | each follower is independent; none slows the journal's writer |

---

## R-PROTO.16 — `turn_cancel` cancels a turn, not a session

`turn_cancel` cancels the context of the turn the session is running. Unlike
`session_stop`, it **MUST** leave the session as it was: loaded, with its history and
checkpoint.

| Rule | Detail |
|------|--------|
| Outcome | the turn ends with the error `turn cancelled` (`runtime.ErrTurnCancelled`), whatever the loop was doing when it noticed; its connection and every watcher receive it, and it is journaled as the turn's `turn_end` error |
| When | at the loop's next model or tool call boundary at the latest; a model call or tool in flight is cancelled through its context |
| Reply | `cancelled` when a turn was running, `idle` when the session exists and was not; an unknown session is an `error` |
| Queue | a message queued behind the cancelled turn still runs |
