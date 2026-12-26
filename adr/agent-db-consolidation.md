# Design note — One database per agent, complete

**Status:** **Proposed** · **Date:** 2026-11-17 ·
**Related:** `adr/agents-concept.md` (A3, A4, and its question table Q5/Q10/Q31),
`adr/agent-boundary.md`, `adr/capability-grants.md`, `adr/coded-sub-agents.md`,
`adr/roles-design.md` ·
**Amends:** the storage scope of skills, generated tools and tool state
(`src/memory/db.ts`), the plugin model (`[[mcp.server]]`, `[plugins]`,
`docs/plugins.md`), and `adr/agents-concept.md` Q5/Q31 — which kept
`processes`, `board_tasks` and operator-facing notifications in the registry;
this note moves all three into agent databases (§1, §6, §6a)

## Context

`adr/agents-concept.md` A4 already gives each agent a dedicated SQLite
database for its conversations, checkpoints and memory. A3 already declares
that an agent's role, skills, self-model and self-reflection are attached to
the agent rather than to the daemon. The store did not follow the concept:
skills live in one daemon-wide `skills` table with two scopes, generated tools
and `tool_state` live in the daemon store, the agent names no runtime version
at all — it runs whatever loop the daemon bundles — and plugins are
boot-time operator processes. An export of an agent today is therefore not
the whole agent.

This note decides the completion: everything that makes an agent that agent —
metadata, skills, generated tools and their state, agent-authored files, its
loop version pin, its message inboxes and outboxes, its boards — lives in the
agent's own database file. What stays outside: the operator's workspace (§4),
the loop module itself (§2), the daemon registry (§7), and the daemon itself.

## Decision

### 1 — The agent database is the unit

One `.db` file per agent holds its identity and version history, sessions and
history, goals, jobs, skills (roles ride in skill frontmatter per
`adr/roles-design.md`, so §3 carries them), generated tools and tool state,
spill and agent-authored files, vectors, message inboxes and outboxes,
boards, and its loop version pin (§2). Copying the file is an export — of a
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

### 2 — The loop module is pinned, not carried

Only Nine builds loop modules, so the agent database stores a **version
pin** — the content hash of one of the loop runtimes the daemon itself builds
and bundles — never the module itself. The module stays a build-time daemon
asset, inside the fixed-shape rule unchanged. The pin buys what carrying the
blob would have bought, at a narrower trust surface:

- each agent keeps running the loop it was built and tested under; a daemon
  upgrade does not flip every agent at once, and a runtime rollout is a
  per-agent repin, not a fleet-wide swap;
- paired with `agent_versions` (§1), a version is a fully reproducible unit:
  this data, this prompt assembly, this loop hash;
- importing an agent imports no executable runtime — an unknown pin is a
  hard error, resolved by the operator upgrading the daemon or repinning
  the agent, never by executing agent-carried code.

The traded-away property is stated openly: an exported file is no longer
self-contained at the runtime level — it runs only on a daemon that carries
the pinned loop. That is acceptable because only Nine builds loops: the pin
names something the daemon can be assumed to have through its own build, not
something only the file holds.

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
This is a capability grant like the existing tool grants, owned by the
operator in `nine.toml`.

### 5 — Plugins are removed; shared tooling is MCP or CLI

The plugin process model — operator-supplied processes discovered at boot
(`[plugins] user_dir`, `[[mcp.server]]`) — is removed. Shared daemon-side
tooling takes two forms only:

- **MCP servers**, configured by the operator, connected over the daemon;
- **CLI tools**, granted as capabilities to agents.

What is removed is the **plugin** lifecycle: discovery, installation,
health, restart and live tool registration. Processes do not disappear
entirely — an MCP server over stdio is a process the daemon spawns and
supervises — but it is operator configuration, not a discovered plugin:
nothing to scan a directory for, install at runtime, or reload. Anything a
plugin did today is one of the two forms. Plugin code that must execute is
extracted to the workspace (or another operator-named directory) and run as
one of the two forms. The existing A7 runtime-install flow is superseded by
this simplification.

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

### 7 — The daemon registry stays minimal

A small registry database remains, always open, holding: the agent roster
(agent id, name, path to its database, status), `session_index` for fan-out
reads, `worker_tokens`, daemon configuration state, and the per-outbox
message-delivery cursors of §6. It holds no agent content: cursors, like
`session_index` and `worker_tokens`, are coordination state, not content.
Cross-agent queries and delivery resolve through the registry into
per-agent databases, opened under the existing LRU pool.

### 8 — Workspace boundary and import trust

Two boundaries are fixed here: (a) the operator's filesystem is outside every
agent database, reachable only through the §4 capability — an agent's file
system is its database plus whatever of the workspace it was granted; (b)
importing an agent database imports code — skills and tool source that will
execute. The import path validates every blob (sha256, size) against
its recorded hash, and imported capabilities land in the same operator-grant
review (`nine.toml`) that generated tools get today. Nothing executes on
import; execution is gated by the operator's grants. A loop pin the daemon
does not recognize is a hard error (§2), not a trust decision: the daemon
never executes agent-carried runtime code.

## Consequences

- Export, import, backup, versioning and deletion of an agent are all one
  file operation; A3 becomes literally true — with one stated exception:
  the loop module is pinned, not carried, so a restored file runs only on a
  daemon that carries the pinned loop (§2).
- Same-name skills or tools in two agents can no longer collide — the shared
  primary key disappears with the shared table.
- Cross-agent scans become fan-outs through the registry; hot daemon-side
  sweeps (e.g. tool-state expiry) are re-scoped per database.
- Schema migration (`migrate.ts`) becomes per-agent-file: numbered steps must
  be idempotent and cheap enough to run on every LRU reopen, and an agent
  database carries its own schema version alongside the registry's.
- Removing plugins deletes a whole lifecycle — process discovery, health,
  restart, live tool registration — in exchange for configuration-only MCP
  servers and capability-gated CLI tools.
- A rejected workspace grant is the isolation story: an agent with no
  workspace and no messages is bounded by exactly one file.
- Agent-owned schedules fire only while the agent's store is open: the daemon
  wakes an idle agent for a due schedule, and a store opened late must run
  missed fires per its own catch-up rule, not lose them.
- Delivery is at-least-once by construction: receivers dedupe, senders do not
  need to confirm.
- The fixed-shape rule stands unamended: an agent file carries data and a
  loop hash, never its own runtime — importing an agent can never import an
  executable loop, and runtime upgrades are daemon builds plus per-agent
  repins.
