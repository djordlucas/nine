# Design note — Agent-generated Wasm tools, capability-gated

**Status:** **Proposed** (2026-12-18) · **Related:** `adr/wasm-agents.md`,
`adr/modular_nine.md`, `adr/capability-grants.md`, `adr/orchestrator-board.md`,
`spec/contracts/dispatcher.md`, `cmd/agentwasm/wit/agent.wit` · **Amends:**
`adr/wasm-agents.md` — adds a tool tier to the Wasm model; the hard rule (the
daemon never links a Wasm runtime) is unchanged

The daemon stays **single-node**: one process, one SQLite store, the single
policy point — no Raft, no multi-instance control plane, no storage decoupling
(those were explored in the `adr/runtime-platform.md` draft, parked on closed
PR #393). Agents already run as Wasm modules in a wasm-runner child (`adr/wasm-agents.md`). This note adds the
missing piece: **models can generate and run their own tools as Wasm**, safely,
because tool code is untrusted. Tools are fronted by an MCP tool (`wasm_run`)
so agents have one uniform call path — everything goes through the dispatcher —
and a Wasm tool can call **other MCP tools and built-ins** through the same
dispatcher, with the caller's grants applied.

**Recommendation:** keep the daemon single-node; run each agent in its own
wasm-runner process for fault isolation; store agent-generated tools in the
SQLite store (hash-addressed, immutable); run them as Wasm instances under the
capability-grant system (§5) with per-call gates, fronted by `wasm_run`; manage
tools and grants from the existing web UI (§6).

---

## 1. Decision

Invariants (all inherited, none bent):

1. The daemon never links a Wasm runtime — every instance lives in a runner child.
2. The daemon is the single policy point: grants and the authorizer are applied
   daemon-side on every capability call; a world import is a grant of *access*,
   not of *permission*.
3. Tool code is untrusted: it runs only as a Wasm instance with a granted world.

Non-goals (explicitly out of scope here): distributed/multi-node anything,
storage decoupling, long-lived tool-provider modules — explored in the parked
`adr/runtime-platform.md` draft (closed PR #393), not part of this note.

| Piece | Shape |
|---|---|
| Agents | Wasm modules, as today — **one runner process per agent** (default): a hung or crashed runner kills only its agent; the daemon supervises N runner children instead of 1 |
| Agent-generated tools | Wasm modules run on demand via the `wasm_run` MCP tool in the calling agent's runner, instantiated with a world built from the caller's grants |
| Tool code sharing | Compiled module (or source + hash) pushed to a `tools` namespace in the store; any agent can pull and run it |
| Tool → tool calls | The tool's world imports `nine:runtime/tools`; the runner forwards to the daemon dispatcher, which routes to MCP servers **and built-ins**, per-call authorized with the caller's grants. A Wasm tool never opens a socket directly |
| Compilation | Existing toolchain MCP plugin (Go → wasip1/wasip2), so the toolchain stays out of the Nine image. `wasm_run` generalizes the existing gated `go_run` tool (`adr/wasm-agents.md` P4): write → compile → push → run, with gates |

## 2. Capability gating

A tool instance gets exactly the capabilities its grant allows, enforced at two
levels — structurally at instantiation, per call daemon-side. Defaults come from
the ceiling reconciled into the store at boot (`adr/capability-grants.md`):
network off, fs limited to the workspace, no `deps`/`net.http`.

| Capability | Default | Enforcement | Grant mechanism |
|---|---|---|---|
| Network | **Not granted** (no `wasi:sockets` import, no proxy); any network need is a mediated daemon-side import, per grant | link-time + per call | explicit capability request (`adr/capability-grants.md`) |
| Filesystem | Preopened directories only, scoped per grant | link-time (preopen) + per call (path check daemon-side) | world `fs` import |
| Store | Scoped namespace handle (`nine:runtime/store` WIT resource) | link-time (handle) + per call (authorizer) | grant row in the store |
| LLM / journal / HITL | `nine:runtime/llm`, `journal`, `hitl` imports as granted | per call | grant rows |
| Timeouts | Host-side deadline on every capability call and on the run itself; expiry kills only the instance | runner watchdog | runner, not the module |
| Memory / CPU | Per-instance linear-memory cap (`[agents] max_memory_mb` maps to the runner handshake's `MaxMemoryMB`); trap kills the instance only | wasmtime | runner cap |
| Output size | Capped; oversized output spilled to the store and returned by reference (`adr/tool-output-spill.md`) | dispatcher | always on |

Tool results fed back to the model pass the injection-framing guards of
`adr/orchestrator-board.md`. Every run is journaled at the host boundary with
provenance (`tool:<hash>#run`), so the audit trail exists in one place even
though WIT calls are not line-inspectable like the NDJSON bridge.

## 3. WIT sketch

```wit
package nine:runtime@0.1.0;   // semver'd; bump when interfaces change

record tool-input  { json: string }                 // tool args as JSON
record tool-output { text: string, data-ref: string } // data-ref = store spill for large output

interface tools {
  // reaches MCP servers and built-ins via the daemon dispatcher,
  // with the caller's grants; large outputs spilled by reference
  call: func(name: string, input: tool-input) -> result<tool-output, tool-error>;
}
interface store {
  resource kv { get: func(ns: string, key: string) -> result<list<u8>, _>;
                put: func(ns: string, key: string, val: list<u8>) -> result<_, _>; }
}
interface fs { /* preopened dirs, only when granted */ }

world wasm-tool {
  import tools;          // granted per run
  import store;          // scoped namespace, optional
  import fs;             // only if fs grant exists
  // network proxy import — only if network=proxy grant exists
  export run: func(input: tool-input) -> result<tool-output, tool-error>;
}
```

## 4. Lifecycle

1. **Write** — the model writes tool code; the toolchain MCP plugin compiles it
   to wasip1/wasip2.
2. **Push** — module + content hash stored in the shared `tools` namespace;
   entries are immutable (a change is a new hash), so a run is reproducible and
   provenance is exact.
3. **Pull + run** — `wasm_run` pulls by hash from the store, the runner verifies
   the module against the hash, instantiates with the caller's grants as the
   world, applies the timeout. Verified modules are cached in the runner keyed
   by hash; the cache is bounded and evicted LRU.
4. **Call** — inside the tool, `tools.call` reaches MCP tools and built-ins via
   the dispatcher, authorized per call with the caller's grants.
5. **Cleanup** — `tools` namespace entries are garbage-collected when no grant
   references them and no run provenance exists (operator-configurable TTL);
   tombstoned entries are never reused.

### 4.1 Where tools are stored

**The store, not the workspace.** Tool modules live in the `tools` namespace of
the SQLite store, content-hash addressed and immutable (§4). Rationale: the
blob, its grant rows, and the journal provenance commit atomically; `nine
trace`/`nine replay` read the same file via WAL; `internal/backup` snapshots it
in one place; and reads are authorizer-gated per namespace. The workspace stays
the agent's own namespace (`adr/file-namespaces.md`) — system-owned tool
artifacts do not belong there because agents could tamper with them; the hash is
verified at pull regardless. Operators inspect tools via the store browser / CLI,
not via the filesystem.

## 5. Capability grants for Wasm tools

This extends the implemented grant system (`adr/capability-grants.md`:
`capability_requests` / `capability_grants` tables, operator approval installing
the ceiling on the running daemon) to Wasm tool instances. A **grant** is a row
naming subject (caller role or agent), capability kind, and scope:

| Capability kind | Scope values | Default |
|---|---|---|
| `network` | none / `proxy` (mediated daemon-side import) | **none** |
| `fs` | preopened dir paths, workspace-rooted | workspace only |
| `store` | namespace prefix (e.g. `tools`, `scratch:<session>`) | caller's own namespaces only |
| `llm` / `journal` / `hitl` | on/off per kind | llm + journal on for agents, off for tools unless granted |
| `time` | max run seconds | default cap, always enforced |
| `memory` | max linear-memory MB | `[agents] max_memory_mb` ceiling |

Flow:

1. **Request** — a tool run that needs more than the default files a
   `capability_request` row (the existing advertised `capability_request` tool).
2. **Decide** — the operator approves or declines; only the operator can grant.
   Approval writes the `capability_grants` row on the running daemon, no
   restart; `nine.toml` is reconciled into the store at every boot
   (`adr/capability-grants.md` §1).
3. **Instantiate** — the runner builds the tool's WIT world from the caller's
   grants: an import is present only if granted. Access is structural.
4. **Enforce** — every capability call is still authorized daemon-side with the
   caller's grants before execution. Permission is per call.
5. **Revoke** — a grant change revokes affected handles; in-flight calls fail
   closed (the runner drains and rejects, never completes, them).

## 6. UI surface for tools and grants — plan

Extend the existing web UI (`docs/web-ui.md`); the UI reaches Nine only through
the REST API, so every screen below is an API endpoint first. Style rules
follow the UI's own conventions (tags for state, red only for failure/needs-you,
dashed boxes for empty).

| Surface | Shows | Actions |
|---|---|---|
| **Tools → "Generated (Wasm)" group** (new group beside built-ins/plugins/skills) | every module in `tools:`/`toolsrc:`: name, hash (short), author session, created, size, run count, last run, the grants it has run under | — |
| **Tool detail** (opens from the list) | source viewer (read-only, from `toolsrc:<hash>`), module meta (format wasip1/wasip2, size, hash), run history (journal events with provenance `tool:<hash>#run`), grants used | **Run test** (JSON input form → sandboxed grant set, result shown inline), **Copy source** (into a new draft), **Revoke** (tombstone; hash kept for audit) |
| **Inbox** (existing) | capability requests to approve/deny (existing) **plus** a "capabilities in force" list: every `capability_grants` row — subject, kind, scope | approve / deny a request; **revoke** a grant row (takes effect on the running daemon, §5) |
| **Journal** (existing) | new event kind `tool_run`, filterable, payload = hash + caller + grants + duration | open event → jumps to the tool detail |
| **Conversation turn inspect** (existing) | a `wasm_run` call renders like any tool call (args = hash + input, output), with a link to the tool detail | — |

API endpoints (all under the existing `/api/v1`, same auth as the UI):

| Method | Path | Purpose |
|---|---|---|
| GET | `/tools/generated` | list generated tools with meta + run counts |
| GET | `/tools/generated/{hash}` | module meta + grants used |
| GET | `/tools/generated/{hash}/source` | source from `toolsrc:{hash}` |
| POST | `/tools/generated/{hash}/run` | test invocation under a sandbox grant set |
| POST | `/tools/generated/{hash}/revoke` | tombstone |
| GET | `/grants` | active capability grants |
| POST | `/grants/{id}/revoke` | revoke a grant, live |
| GET | `/events?kind=tool_run` | journal filter for tool runs |

Capability requests keep their existing endpoints; the Inbox just gains the
grants list. Mobile: the generated-tools list opens full-screen per the UI's
phone rules.

## 7. Phasing

| Phase | Work | Done when |
|---|---|---|
| P0 | `wasm_run` MCP front in the dispatcher; WIT `nine:runtime/tools` import bridged to the dispatcher (MCP + built-ins); per-call authorization; host-boundary journaling | a generated tool runs via `wasm_run` and calls an MCP tool and a built-in; the `adr/wasm-agents.md` parity/eval case set passes through the new front |
| P1 | Capability gates (§2) + grant flow (§5): fs preopens, memory cap, timeouts, scoped store namespaces; `capability_request` → operator approval → live grant | every gate in §2 has a failing-then-passing test; an approved grant changes a running daemon's behavior without restart |
| P2 | Flip the agent runner topology from one shared runner to one runner process per agent; supervision loops over N children. The shared runner remains for tools spawned ad hoc | killing one agent's runner leaves the others serving |
| P3 | UI surface (§6): generated-tools section on Builder › Tools, grant management in Inbox, journal provenance filter | operator can list, inspect, test, revoke a tool and decide a request from the UI |

## 8. Model ergonomics: skill, source access, compilation

**Skill.** Ship a `wasm-tools` skill (in `skills.d/`, served by the existing
`skill_*` tools) that teaches the model the machinery: how to write a tool in Go,
compile it, push it, run it via `wasm_run`, call MCP tools and built-ins from
inside it, and request a capability when a gate blocks it. Without the skill the
machinery exists but is undiscoverable.

**Source access.** Models get read/copy access to tool *source*, so they can
read, modify, and copy existing tools easily. Both artifacts are stored per hash:
the compiled module in `tools:<hash>` and the source in `toolsrc:<hash>` (this
resolves open question §9.2: store both). Read/copy is exposed through store
namespace grants (`toolsrc` readable by all agents by default; `tools` pull by
hash) and surfaces in the Builder › Tools UI. Modify = write new source,
compile, push as a **new** hash — entries are immutable, so provenance never
rewrites.

**Compilation pipeline** (not previously defined; the existing gated `go_run`
shows the pattern, this generalizes it):

1. Model writes Go source for the tool (world `wasm-tool`, §3).
2. `wasm_run` (or an explicit `tool_compile`) sends the source to the **toolchain
   MCP plugin**, which runs `go build`/`tinygo build` for wasip1/wasip2 — the
   toolchain never enters the Nine image. Compile has its own timeout and size
   cap (module ≤ 10 MB, open question §9.1).
3. The plugin returns the module bytes; the daemon hashes them (sha256), stores
   module in `tools:<hash>` and source in `toolsrc:<hash>`.
4. The run then proceeds as §4: pull by hash, verify, instantiate with grants.

## 9. Open questions

1. Tool size vs the store quota: wasm modules are KBs–low MBs, but many of them
   share the `[processes]` database's `max_page_count` ceiling — raise it for
   the memory store, or cap module size at push time? Leaning: cap at push
   (e.g. 10 MB) and keep the default quota.
2. ~~Store source + compiled module, or module only?~~ **Decided: both** — module in
   `tools:<hash>`, source in `toolsrc:<hash>` (§8), so models can read/modify/copy.
3. Should an agent be able to run a tool it did not author? Default per §1:
   yes, any agent can pull from the shared namespace — confirm that is the
   intent, or scope pulls per author.

## 10. Test plan

- P0: a generated tool runs via `wasm_run`, calls an MCP tool and a built-in
  through the dispatcher, and is refused when outside the caller's grants; every
  run journaled with provenance; the existing `go_run` eval case set passes
  through the new front (parity gate).
- P1: a tool with no network grant fails at link time if it imports sockets;
  fs access outside preopened dirs fails; timeout expiry kills only the
  instance, not the runner; an ungranted store namespace is refused daemon-side;
  a tool attempting to call a built-in above the caller's grants is refused and
  journaled; oversized output is spilled by reference, never inlined.
- Grants: a `capability_request` for `network=proxy` is inert until the operator
  approves (row lands in `capability_grants` on the running daemon); after
  approval the same tool instantiates with the proxy import; after revocation
  in-flight calls fail closed and new runs fail at link time.
- Storage: a tool module is pulled by hash from the store, verified against the
  hash, and absent from the workspace filesystem; a tampered module fails hash
  verification and the run is refused and journaled.
- P2: killing one agent's runner process leaves other agents' runners serving.
- P3: the UI lists generated tools with provenance, runs a sandboxed test
  invocation, revokes via tombstone, and approves/declines a capability request
  from the Inbox with effect on the running daemon.
- Skill/compile/source: the `wasm-tools` skill is served to models; a model
  reads a tool's source from `toolsrc:<hash>`, modifies it, compiles via the
  toolchain MCP plugin under the size/timeout caps, and the new module lands as
  a new hash with the old entry untouched.
