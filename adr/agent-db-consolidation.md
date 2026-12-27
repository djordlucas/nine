# Design note — One database per agent, complete

**Status:** **Proposed** (revised 2026-12-26: custom-loop rules §2, modes as
loop code §2b, Builder loop step §2c, JS/Javy build path; grants as registry
state §7a with Builder grants surface §2d; loop-management skills and
context §2e; sub-agents contained in the parent's database §6b; the wasm
host concretized on the TypeScript/Node daemon §2) · **Date:**
2026-11-17 ·
**Related:** `adr/agents-concept.md` (A3, A4, A8 — its Builder UI is extended
by §2c's loop step and §2d's grants surface, and its question table
Q5/Q10/Q31),
`adr/agent-boundary.md`, `adr/capability-grants.md` (its store-over-file
doctrine carries over; §7a keys its grants per agent and adds the
daemon-written ID with fail-closed recognition), `adr/coded-sub-agents.md`,
`adr/roles-design.md`, `adr/agent-processes.md` (its live/slice/cron modes
are re-specified as loop code in §2b), `adr/wasm-agents.md` (its runner and
blob model carry over; §2 supersedes its Go toolchain choice for loops) ·
**Amends:** the storage scope of skills, generated tools and tool state
(`src/memory/db.ts`), the plugin model (`[[mcp.server]]`, `[plugins]`,
`docs/plugins.md`), the fixed-shape rule as narrowed in §2, the residence of
the agent-loop wasm runtime, `adr/agents-concept.md` Q5/Q31 — which kept
`processes`, `board_tasks` and operator-facing notifications in the registry;
this note moves all three into agent databases (§1, §6, §6a) — and
`adr/wasm-agents.md` §4's `go_run` tool, superseded by JS tooling (§2)

## Context

`adr/agents-concept.md` A4 already gives each agent a dedicated SQLite
database for its conversations, checkpoints and memory. A3 already declares
that an agent's role, skills, self-model and self-reflection are attached to
the agent rather than to the daemon. The store did not follow the concept:
skills live in one daemon-wide `skills` table with two scopes, generated tools
and `tool_state` live in the daemon store, the agent-loop wasm runtime is a
build-time bundled asset, and plugins are boot-time operator processes. An
export of an agent today is therefore not the whole agent.

This note decides the completion: everything that makes an agent that agent —
metadata, skills, generated tools and their state, agent-authored files, its
wasm runtime, its message inboxes and outboxes, its boards — lives in the
agent's own database file. What stays outside: the operator's workspace (§4), the
daemon registry (§7), and the daemon itself.

## Decision

### 1 — The agent database is the unit

One `.db` file per agent holds its identity and version history, sessions and
history, goals, jobs, skills (roles ride in skill frontmatter per
`adr/roles-design.md`, so §3 carries them), generated tools and tool state,
spill and agent-authored files, vectors, message inboxes and outboxes,
boards, and its wasm runtime (§2). Copying the file is an export — of a
closed store; a running agent is exported through SQLite's online backup
(backup API / `VACUUM INTO`), never a naive copy of a hot file. A closed
store must be exactly one file: stores checkpoint (and delete WAL/journal
sidecars) on LRU close, so "delete the file is deleting the agent" and
"copy the file is exporting it" are literally true. Importing a file is
loading a whole agent: on first open the daemon runs the numbered migration
steps (`migrate.ts`) to the current schema, gated by the §8 blob validation,
so an export back out is always current. `agent_versions` lives in the agent
database, not the registry: an agent's version history is its own, and it
travels with the file.

Jobs, processes and cron schedules are agent-owned: each agent holds and
fires its own schedules in its database when its store is open, and the
daemon's role is to wake the agent when a schedule is due. This amends
`adr/agents-concept.md` Q31, which kept `processes` in the registry because
board/process coordination was cross-agent: with boards agent-local (§6),
no process kind is cross-agent by nature anymore, so the registry loses its
last reason to hold them. Operator-facing notifications are daemon events
and stay in the registry (§6a) — also amending Q31, which held
`notifications`/`user_notifications` per-agent; notifications addressed to
the operator are about the operator, not the agent.

### 2 — Agent loop wasm lives in the agent database

The purpose of carrying the loop in the agent database is **custom and
modifiable loops**: an agent is not restricted to a stock runtime the daemon
happens to bundle — its loop can differ per agent, be replaced, and be
modified as agent state, the way skills and tools are. A version pin into the
daemon's bundled runtimes (the alternative considered) is simpler and safer,
but forecloses exactly this: it restricts every agent to loops the daemon
already built, so a custom loop could never travel with its agent.

The wasm runtime an agent runs on is agent state, not daemon state: it is
stored in the agent's database as a content-addressed blob (sha256, size
recorded), extracted to disk to execute — to a daemon-managed, content-addressed
cache directory under the daemon's data dir, never the shared workspace
(§4), with the hash re-verified on every extraction, not only at import.
A new daemon can therefore run an
agent on exactly the runtime it was built for, and an upgraded runtime rolls
out per agent, not per daemon. The wasm *host* (the wasmrunner) remains part
of the daemon; only the guest module is agent-scoped.

The host is concrete now that Nine is a **TypeScript/Node daemon**: the
wasmrunner is daemon-owned **Node-side code** — a supervised Node child
process (or an in-process WebAssembly engine, should isolation be traded
away deliberately) instantiating the guest through Node's WebAssembly API or
a wasi-capable embed. There is **no cgo artifact and no per-platform
prebuilt runner binary**: the constraints that shaped
`adr/wasm-agents.md`'s Go runner (wasmtime linked via cgo, runner artifacts
per `GOOS/GOARCH`, the pure-Go-image rule) existed only under the former Go
implementation and are gone with the port. §2b's budgets, timeouts and
memory caps are enforced by Node-side supervision — terminating or
restarting the guest instance from the host — since the Node WebAssembly
API offers no epoch/fuel metering; if instance-level metering is ever
needed, a wasi-capable embed chosen for that feature, not a runtime
migration, is the path.

This amends the fixed-shape rule ("Nine writes skills, plugins and workflows
at runtime — never its own code", `README.md`, and the runtime side of the
agent boundary in `adr/agent-boundary.md`): the agent loop guest is now
runtime-written state, carried per agent. The rule survives in narrowed form —
the daemon's executable and the wasmrunner host stay fixed; the loop module
travels with the agent. Import of a loop blob (§8) is therefore import of
code the daemon will execute as that agent's runtime: the operator's grant
review covers it, and running an imported agent is an explicit act.

The custom-loop mechanism is specified by four rules.

**Authoring — free code, operator-owned capabilities.** An agent may modify
its loop code freely, exactly as it writes generated tools: sandboxed, as
store state (a loop's sandbox is the wasmrunner; the principle is the one
generated tools already follow). What it cannot do is grant itself
capabilities. A loop declares its capabilities the way `tools.capabilities`
does — a declaration, never a grant; grants live in the daemon registry
(§7a) and are the operator's. A loop
version whose declaration exceeds the capabilities the agent holds requires
operator approval before it runs at all.

**Adoption — probation, then rollback.** A new or modified loop does not
become the active loop on write. It runs under probation first, like a
generated tool on probation (`tools.probation`): if the probation run
fails, the agent rolls back automatically to its previous loop, whose blob
is retained in `agent_versions`. For a newly created agent with no previous
loop, the stock blob is the rollback floor. A loop change is a version
event, never an in-place edit of the running loop.

**Host interface — declared, refused on mismatch.** The blob declares the
wasmrunner host-interface version it was built against. The daemon refuses
to run a loop on a mismatched host — a hard error, resolved by rebuilding
or re-approving the loop. A daemon upgrade that changes the interface never
adapts agent code silently; each affected loop surfaces, and its agent's
operator decides.

**Sharing — like skills, gated at the receiver.** A custom loop can be
shared through the workspace (§4) or agent-to-agent messages (§6), with
provenance — author agent, source hash — recorded with the copy. The
receiving agent's operator approves it under the §8 review before it
executes: sharing a loop is importing a loop, with the same trust path.

**Loop language and build path — JavaScript, one Javy toolchain.** A loop
is **JavaScript** against a JS host-interface SDK, compiled to wasm with
**Javy** (QuickJS compiled to wasm; ComponentizeJS for wasip2 components
once a runner supports them). The toolset — compile and bundle — is exposed
as an **MCP server**, §5's one form for shared tooling: never client-side
execution, never an agent-run compiler. **Go is dropped completely**: no Go
toolchain, no Go SDK; if Go is wanted later, it returns as a second SDK
against the same host ABI, not as a second architecture. This supersedes
`adr/wasm-agents.md` §4's `go_run` tool and its Go toolset plugin:
model-written code is JS — compiled by the Javy toolset MCP server — so no
Go toolset ships at all. JS makes the loop
one language with the rest of the agent — skills are markdown, generated
tools and sub-agent programs are JS — so §2's agent-modifies-its-own-loop
rule is the same skill as tool writing, and the §2c Builder edits loop
source the way it edits a skill. The workload justifies it: the loop is
orchestration glue between host calls, and interpreter overhead is noise
against model latency. Javy modules (~1–2 MB) are smaller than either Go
build, and the blob now lives in every agent database. The blob's provenance
records source hash **and Javy version**, so a build is reproducible and a
toolchain upgrade is a visible, operator-decided event — the same
philosophy as the host-ABI rule.

The gate: Javy's QuickJS uses reference counting, not a tracing GC — cyclic
garbage in a long §2b live-mode run leaks — so adoption of the toolchain is
gated on a long-run memory soak, the JS counterpart of the conservative-GC
gate TinyGo would have needed. The existing stock loop blob (built with the
regular Go compiler per `adr/wasm-agents.md`) is a blob like any other and
keeps running; the Go *toolchain* is what is dropped. The stock loop is
re-authored in JS against the SDK as part of this design, after which one
language and one toolchain serve stock and custom loops alike.

### 2b — Agent modes are loop code over host primitives

Today the daemon has three agent modes (`[[process]]`, `adr/agent-processes.md`):
**live** — a live tool (`pursue`, `reflect`, manifest `live = true`) runs
until stopped and drives a session; **slice** — a non-live tool invoked once
per trigger, the old standing-tool shape; and **cron** — the clock (`every`
duration or schedule) with boot reconciliation and `max_running` as the pool
cap. With custom loops, the *policy* of all three is loop code, and only
their *triggers and lifecycle* remain the daemon's:

| Concern | Owner | Mechanism |
|---|---|---|
| What happens when running (pursue/reflect/slice policy) | loop code | custom loop, per agent |
| When it runs (cron, every, wake-me-at) | daemon | schedule requests declared by the loop, granted by the operator |
| How long and how many (`max_running`, budgets, timeouts) | daemon | host-side enforcement |
| Restart, reconciliation, survival | daemon | process machinery |

- **Slice** is one turn per invocation — trivially loop code.
- **Live** is a loop that chooses not to yield: it keeps reflecting and
  deciding to continue until it decides it is done. `pursue` and `reflect`
  collapse from daemon built-ins into loop variants, which is where the
  persistence policy belongs — it is agent judgment, not runtime plumbing.
- **Cron** cannot be loop code, and neither can lifecycle or enforcement:
  a sleeping agent is a closed store, so nothing is executing to schedule
  itself; a loop cannot restart itself after a crash because it is not
  running at that moment; and a loop cannot be trusted to enforce caps
  against itself. The daemon keeps only clock, pool, wake and restart as
  primitive services (§1's agent-owned schedules, daemon-fired).

The split is the same line as capabilities: the loop *declares* intent —
run-until-stopped, wake me at 3am — and the daemon *grants* and enforces it.
The scheduling primitives the host interface grows (`wake_at`, `yield`,
schedule declaration) become part of the §2 host ABI, so they are designed
once and every loop declares against them. `[[process]]` configuration
shrinks accordingly: daemon resource caps and `authoritative` stay in
`nine.toml`; per-process tool and schedule settings move into the agent
database.

### 2c — The Builder UI composes the loop at creation

Custom loops are only real if a person can produce one without leaving the
product, so the Builder UI (`adr/agents-concept.md` A8) extends its compose
flow: creating an agent gains a **loop step** beside role, skills, self-model
and self-reflection (A3). This extends A8's scope — the Builder authors the
agent's runtime, not only its data.

The loop step offers three paths:

- **Stock**: pick a bundled loop runtime; the agent database records the
  default blob and provenance "daemon build". This is the default: no loop
  input beyond it is required, and the rest of the compose flow works as A8
  specifies it.
- **Templated**: start from a stock loop and modify it — the Builder
  surfaces the loop's declarative knobs (scheduling defaults per §2b,
  capability declarations per §2) and, for deeper changes, its JS source,
  so the user edits loop code the way they edit a skill or a generated
  tool: same language, same editor.
- **Generated**: describe the loop in the Builder (or let the daemon's agent
  tooling propose one from the agent's role and self-model); the Javy
  toolset MCP server builds it (§2) — never client-side code execution,
  never an agent-run compiler.

Every path lands the same way: a content-addressed blob in the agent
database with provenance (builder path, author, source hash), capability
declarations shown to the user for review against the §2 authoring rule,
the host-ABI version the build targeted, and the §2 probation applied at the
agent's first run. The compose flow makes the capability review explicit —
the same review a runtime grant would demand later happens at creation,
before anything runs, so an operator creating an agent has already seen and
approved what its loop may do.

After creation the loop step is the loop view of the Builder: version
history (`agent_versions`), probation state, rollback target, and share
provenance per §2's sharing rule.

### 2d — The Builder UI grants surface

Grants are registry state (§7a), so they need their own Builder surface:
the operator manages reach at runtime, in the product, not by editing a
file. The Builder gains a **grants view** per agent:

- **Held grants, next to declarations.** The view shows what the agent's
  registry row grants, beside what its loop, tools and workspace use
  declare — so the gap between declared and granted is visible at a
  glance, and a loop version waiting on §2 operator approval is a row in
  this table, not a mystery.
- **Requests, one click from resolution.** Pending `capability_requests`
  (the existing request path, `adr/capability-grants.md`) queue in the
  view; approve installs the grant on the running daemon, refuse tells the
  agent why — no restart either way.
- **Revoke, effective at once.** Removing a grant is a registry edit; the
  agent's next capability check sees it. The fail-closed rule of §7a is
  what makes revoke safe: reach can only ever shrink to the safe
  built-ins, never below the boundary.
- **Import, as a review screen.** An imported agent arrives unrecognized
  with no grants (§7a, §8); the grants view is where the operator works
  through its declarations and grants what they choose — the same surface
  as creation (§2c) and requests, so an operator learns one review flow
  for all three.

The grants view reads the registry, never the agent database — it renders
the operator's decisions about this daemon, not the agent's opinion of
itself (declarations come from the agent file, and are labeled as such).

### 2e — Skills and context for loop management

A custom-loop feature is only as good as the model's ability to use it, so
loop management ships with the two things that ability needs: skills that
teach it, and context that keeps it current.

**Loop-management skills, provisioned per agent.** The daemon provisions a
small set of stock skills into every agent database (§3's
provisioning-then-ownership): the **authoring rule** — free code, declare
capabilities, never grant yourself; the **adoption path** — probation, what
a failed run means, automatic rollback; the **request path** — the existing
`capability_request` tool, when to use it instead of editing a declaration;
the **scheduling declarations** of §2b — `wake_at`, `yield`, run-until-
stopped; and **sharing** — how a loop travels with provenance and why the
receiver's operator gates it. These skills are markdown like any other:
the agent can read them, and its loop code is written against the same SDK
the skills describe, so the documentation and the surface cannot drift.

**A loop-state context block, every turn.** The host interface exposes the
agent's loop state, and the SDK renders it into the turn's context: active
loop version and provenance, probation state (in probation, passed, rolled
back — with the failure reason), held grants beside current declarations,
and ABI/tool availability. The model therefore knows what it is running on,
what it may reach, and what is pending — without probing tools to find out.
Context assembly is loop code (§2b), so the stock loop ships the reference
rendering and a custom loop may restructure it, but the underlying state
comes from the host: an agent's self-report of its own runtime is
observable, not self-authored.

**Failures as actionable observations.** Probation results, ABI mismatches
and refused capability requests arrive as observations that say what to do
next — rewrite the loop and re-enter probation, roll back, or file a
request — not as silent errors. The §2 rules stay honest only if the model
can see their verdicts; a rollback the model never learned about is a
rerun of the same failure.

### 3 — Skills and generated tools are agent-scoped, shared through tooling

Skills, generated tools and tool state move fully into the agent database —
the daemon-wide `skills`/`tools` tables and their scope conventions are
removed. Sharing still happens, but through agent mechanisms rather than
through a shared table: agents exchange skills and tools through the shared
workspace (§4) or through agent-to-agent messages, and a daemon-side
promotion (a skill or tool adopted as a daemon-wide built-in) is performed by
the daemon's own agent tooling, not by writing into a shared store at runtime.

Operator-authored skills (`[skills].user_dir`, today read at boot) change
home the same way: they are per agent, provisioned into the agent database at
creation or when the operator assigns them, and an operator can share one
skill file with one or more agents. The "one store, two scopes" convention is
replaced by "provisioning, then ownership": the source of a skill is
provisioning metadata; the copy in the agent database is the skill that runs.

### 4 — The workspace is daemon-owned and shared, with per-agent access

The operator's workspace — the bind-mounted, human-shared directory — is
**never** inside any agent database. It stays daemon-owned and shared by
default. A per-agent capability decides workspace access: an agent can be
granted the workspace (it reads and writes the shared directory) or denied it
(a truly isolated agent, whose file system is only what its database holds).
This is a capability grant like the existing tool grants — operator-owned,
held in the daemon registry (§7a), never in the agent database: workspace
access is the operator's decision about this daemon, not a property that
travels with the agent.

### 5 — Plugins are removed; shared tooling is MCP

The plugin process model — operator-supplied processes discovered at boot
(`[plugins] user_dir`, `[[mcp.server]]`) — is removed. Shared daemon-side
tooling takes **one form only**:

- **MCP servers**, configured by the operator, connected over the daemon.

Direct command execution stays what it already was: the `shell` built-in,
capability-gated as a tool grant — not a shared-tooling form of its own.
What is removed is the **plugin** lifecycle: discovery, installation,
health, restart and live tool registration. Processes do not disappear
entirely — an MCP server over stdio is a process the daemon spawns and
supervises — but it is operator configuration, not a discovered plugin:
nothing to scan a directory for, install at runtime, or reload. Anything a
plugin did today is an MCP server or the `shell` built-in. Plugin code that
must execute is extracted to the workspace (or another operator-named
directory) and exposed as one of them. The existing A7 runtime-install flow
is superseded by this simplification.

### 6 — Messages, boards and sessions are agent-owned; the daemon delivers

Message inboxes and outboxes are per-agent tables in the agent database: the
daemon's only role is delivery between them, and it holds no message content
of its own. Delivery spans two database files, so it is not transactional:
it is **at-least-once**, with a durable delivery cursor per outbox held in
the registry, crash-resume from that cursor, and dedupe by message id on the
receiver's inbox. Boards are likewise agent-owned: a board and its tasks live in
the owning agent's database, and only that agent's sub-agents (its spawned
workers, run under its roles) claim from it. The operator can still post
(`nine task post`, `POST /api/v1/tasks`) — to a named agent's board, which
amends `adr/coded-sub-agents.md` §5: there is no daemon-wide board shared
across independent agents, and cross-agent work goes through messages or the
workspace, not through a common task pool. This also supersedes Q31's
registry-first ordering with boot reconciliation, which existed for
board/process coordination across the registry and agent databases: with
boards, processes and messages all agent-local, the only remaining
cross-database write is message delivery itself, governed by the
at-least-once rule above.

### 6a — Events split by origin

Agent events (session journals, task events, board events) are stored in the
agent database; daemon events (operator notifications, daemon lifecycle) in
the daemon registry. This amends the single daemon-wide `session_events`/
`event_cursors` shape: a subscriber that today tails one journal now resolves
through the registry which agent database holds the events it wants, and the
daemon routes wake paths (`Daemon.WakeAgent`) per agent.

### 6b — Sub-agents are contained in the parent's database

A sub-agent — a delegation under a leaf role per `adr/coded-sub-agents.md`,
or a spawned worker — is **not** an agent in the §1 sense: it gets no
database file of its own, no roster entry in the registry, and no loop
blob of its own. Everything a sub-agent produces is stored in its **parent
agent's database**: its child session in the parent's session journal, its
task and board events among the parent's events (§6a), and its board
claims on the parent's board tables (§6). The registry's `worker_tokens`
remain what they are — coordination state for wake paths, never content.
Exporting the parent therefore exports its sub-agents' history with it,
and deleting the parent deletes them; a sub-agent has no export identity
of its own.

The loop question answers itself under this rule: a sub-agent runs **under
the parent's runtime** — the delegation is driven by the parent's loop blob
and the wasmrunner host it already runs on, with its leaf role deciding
which capabilities it may reach (`adr/roles-design.md`). A sub-agent
therefore has no loop of its own to author, adopt or share: §2's
custom-loop rules apply to agents, not to delegations. If a delegation ever
needs a different loop, it becomes an agent — a new database, a roster
entry, its own blob under §2's probation — and coordinates with its
origin through messages or the workspace (§6, §4), not through the
parent's board.

### 7 — The daemon registry stays minimal

A small registry database remains, always open, holding: the agent roster
(agent id, name, path to its database, status), `session_index` for fan-out
reads, `worker_tokens`, daemon configuration state, the daemon events of
§6a (operator notifications, daemon lifecycle), and the per-outbox
message-delivery cursors of §6, and the per-agent capability grants of §7a.
It holds no agent content: grants, cursors, like
`session_index` and `worker_tokens`, are coordination state, not content —
and daemon events are about the daemon and the operator, not about any
agent. Cross-agent queries and delivery resolve through the registry into
per-agent databases, opened under the existing LRU pool.

### 7a — Grants live in the registry, keyed by agent ID; fail closed

Grants are operator decisions about *this daemon*, so they live in the
daemon registry, keyed by agent ID — not in `nine.toml` and not in the agent
database. This is the per-agent form of what `adr/capability-grants.md`
already implemented daemon-wide: the file declares a baseline, the store
holds what is in force, and an approval installs on the running daemon.
`nine.toml` keeps resource configuration and the boot baseline that is
reconciled into the registry; runtime approvals, reviews and removals act on
the registry directly, with no file edit and no restart.

To recognize its agents, the daemon **writes its agent ID into the agent
database** at creation, and every grant row in the registry is keyed by that
ID. The rule is fail closed: an agent database whose ID is missing, or
whose ID the registry does not know, gets **no grants by default** — only
the safe built-ins apply; nothing operator-granted runs until the operator
grants to the recognized ID. Losing the ID in an agent database therefore
means losing the agent's grants, never the boundary: the agent cannot
regain reach by rewriting its own file, because reach was never in the file.

Grants do not travel with an exported agent. An imported database arrives
with its old ID or none; this daemon does not recognize it, so it starts
with no grants and the operator grants what they choose after the §8
review. Portability (§1) and trust (§8) stay separate decisions on purpose.

### 8 — Workspace boundary and import trust

Two boundaries are fixed here: (a) the operator's filesystem is outside every
agent database, reachable only through the §4 capability — an agent's file
system is its database plus whatever of the workspace it was granted; (b)
importing an agent database imports code — skills, tool source and wasm blobs
that will execute. The import path validates every blob (sha256, size) against
its recorded hash. Grants do not come with the file (§7a): an imported
agent is unrecognized, so it starts with no grants and the operator grants
what they choose in the runtime review `adr/capability-grants.md`
established. Nothing executes on
import; execution — including the agent's loop module (§2) — is gated by the
operator's grants, and running an imported agent is an explicit operator act.

## Consequences

- Export, import, backup, versioning and deletion of an agent are all one
  file operation; A3 becomes literally true.
- Same-name skills or tools in two agents can no longer collide — the shared
  primary key disappears with the shared table.
- Cross-agent scans become fan-outs through the registry; hot daemon-side
  sweeps (e.g. tool-state expiry) are re-scoped per database.
- Schema migration (`migrate.ts`) becomes per-agent-file: numbered steps must
  be idempotent and cheap enough to run on every LRU reopen, and an agent
  database carries its own schema version alongside the registry's.
- Removing plugins deletes a whole lifecycle — process discovery, health,
  restart, live tool registration — in exchange for configuration-only MCP
  servers (§5) and the existing `shell` built-in.
- A rejected workspace grant is the isolation story: an agent with no
  workspace and no messages is bounded by exactly one file.
- Agent-owned schedules fire only while the agent's store is open: the daemon
  wakes an idle agent for a due schedule, and a store opened late must run
  missed fires per its own catch-up rule, not lose them.
- Delivery is at-least-once by construction: receivers dedupe, senders do not
  need to confirm.
- Sub-agents are contained in the parent's database (§6b): no file, roster
  entry or loop of their own — they run under the parent's runtime and its
  roles, and travel inside the parent's export.
- The agent-facing modes lose their daemon vocabulary: `pursue` and
  `reflect` collapse from daemon built-ins into loop variants (§2b), and
  `[[process]]` shrinks to daemon resource caps and `authoritative`, with
  per-process tool and schedule settings living in agent databases.
- One language serves the whole agent: skills are markdown, generated tools
  and sub-agent programs are JS, and the loop is JS compiled by one Javy
  toolchain (§2) — the stock loop is re-authored in JS under the same SDK.
- The host ABI grows scheduling primitives (`wake_at`, `yield`, schedule
  declaration, §2b): every loop declares against them, so they are designed
  once.
- Grants are registry state keyed by agent ID (§7a): no grant edit needs a
  restart, grants never travel with an exported agent, and an agent whose
  ID is lost loses its grants — not the boundary. Portability and trust are
  separate decisions.
