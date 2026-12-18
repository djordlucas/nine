# Design note — The runtime as a Wasm platform

**Status:** **Proposed** (2026-12-18) · **Related:** `adr/wasm-agents.md`,
`adr/agent-processes.md`, `adr/agent-boundary.md`, `adr/modular_nine.md`,
`adr/capability-grants.md`, `spec/contracts/wire-protocol.md`,
`spec/contracts/dispatcher.md`, `cmd/agentwasm/wit/agent.wit` · **Amends:**
`adr/wasm-agents.md` — the module world grows from `wasi:cli`-only to typed
runtime imports. The hard rule (the daemon never links a Wasm runtime) is
unchanged; "modules are pure clients" is refined: modules become clients of a
*platform* the runner hosts, while the daemon remains the policy owner

Nine's daemon is today the platform and Wasm modules are its clients: a wasip2
agent component's world is `wasi:cli` alone (`cmd/agentwasm/wit/agent.wit`), and
every runtime capability — LLM queue, tool dispatch, store, journal, HITL — is
reached over a stdio-bridged NDJSON socket (`spec/contracts/wire-protocol.md`).
This note proposes the inversion: **the runtime becomes the universal platform
most Nine code runs on**. The wasm-runner exposes runtime capabilities as
**typed Wasm imports (WIT resources)**, and agents **consume them as clients of
the platform**. Everything else — tools, plugins, storage — stays **MCP**, the
one wire protocol that crosses a process boundary (`adr/modular_nine.md`);
untrusted agent-authored tools run as Wasm via an MCP front (§5); storage is an
MCP server over a Raft-backed store (§6, §7); agents on different instances
message each other through the replicated store (§6a). Wasm where code is
untrusted, MCP where it is served.

*Terminology:* in this note **platform** means the capability surface hosted by
the wasm-runner — not the `internal/runtime` wiring package, which this design
does not touch. The **daemon** is the native process that owns policy (authorizer,
roles, grants) and the LLM queue; the **runner** is the child process that hosts
Wasm instances.

---

## 1. Problem

The module/daemon boundary is a stringly-typed protocol, and the set of things
that can run as modules is fixed:

| Today | Where | Consequence |
|---|---|---|
| Module world = `wasi:cli` only; all Nine capabilities behind an NDJSON socket | `cmd/agentwasm/wit/agent.wit`, `spec/contracts/wire-protocol.md` | The contract is JSON fields checked by test, not by the linker; every new capability is a new message type on both sides |
| Policy enforced by inspecting messages daemon-side | dispatcher, authorizer | Safe today, but the socket is one undifferentiated channel: nothing at instantiation time limits what a module may *ask* for — the boundary is not structural |
| Only agent loops are modules; tools/plugins are subprocess MCP servers | `adr/modular_nine.md`, `adr/wasm-agents.md` | Two execution models (wasm modules vs subprocess plugins) for the same job: running sandboxed code |
| The store is owned by the daemon as a special case | `adr/agent-processes.md` | Storage is not a platform capability, so it cannot be a module — the swappable-backend idea has no home |
| Wire traffic is inspectable NDJSON | `spec/contracts/wire-protocol.md` | Good for debugging; WIT host calls need equivalent tracing at the boundary — budgeted in P0 |

## 2. Decision

The wasm-runner becomes the **host of the runtime platform**: it satisfies
the imports in a module's world by calling into the daemon, and it mediates
everything a module can do. Two kinds of module, one model — **everything else
(including storage) is MCP**:

| Module kind | World imports (runtime capabilities) | World exports |
|---|---|---|
| **agent** | `nine:runtime/llm`, `nine:runtime/store` (scoped namespace), `nine:runtime/journal`, `nine:runtime/tools` (allowlist), `wasi:cli` | `wasi:cli/run` |
| **untrusted tool** (run on demand, §5) | only what its grant allows: `tools`, `store` (scoped), FS preopens — never network | a run entrypoint |

Storage is not a module kind: it is an **MCP server fronting the Raft-backed
store** (§7), reached by the daemon like any other MCP server.

```wit
package nine:runtime@0.1.0;   // semver'd; the runner can link several versions

record message     { role: string, content: list<content-block> }
record call-request  { model: string, messages: list<message>, tools: list<tool-def> }
record call-response { text: string, tool-calls: list<tool-call> }

interface llm {
  resource queue { submit: func(req: call-request) -> result<call-response, llm-error>; }
}
interface store {
  resource kv {
    get: func(ns: string, key: string) -> result<list<u8>, store-error>;
    put: func(ns: string, key: string, val: list<u8>) -> result<_, store-error>;
  }
}
interface journal { append: func(ev: event) -> result<u64, _>; }   // returns seq
interface tools {
  // large outputs are returned as a store reference, not inline
  // (adr/tool-output-spill.md pattern)
  call: func(name: string, input: tool-input) -> result<tool-output, tool-error>;
}
interface objectstore { /* mediated S3, §7 — credentials never cross */ }
interface fs          { /* preopened dirs only */ }
interface hitl        { /* ask-human, capability requests */ }

world agent {
  include wasi:cli/imports@0.2.12;
  import llm; import store; import journal; import tools; import hitl;
  export wasi:cli/run@0.2.12;
}

world wasm-tool {
  // granted per run, per capability request — never network
  import tools;   // MCP tools, mediated by the daemon dispatcher (§5)
  import store;   // scoped namespace
  export run: func(input: tool-input) -> result<tool-output, tool-error>;
}
```

Invariants:

1. **The daemon never links a Wasm runtime** (`adr/wasm-agents.md` hard rule,
   unchanged): the runner child hosts every instance; the daemon stays pure Go.
2. **The daemon stays the single policy point**: the runner forwards capability
   calls to the daemon, which applies the authorizer, roles and grants *before*
   executing. An import is a *grant of access*; permission is still checked per
   call. The Wasm boundary makes access structural; the daemon keeps enforcement.
3. **Modules are pure**: no state of their own beyond linear memory; all durable
   state lives in the runtime's store. Same invariant as today.
4. **Untrusted tool code enters only through the dispatcher**: agents run it via
   the `wasm_run` MCP front (§5), never directly; agents cannot call a module
   instance directly, only via `tools.call` mediated by the dispatcher (guards
   from `adr/orchestrator-board.md` — injection framing, duplicate and bound
   checks — apply unchanged).

## 3. Why this shape

| Goal | How the platform model serves it |
|---|---|
| **Flexible** | Any language with a Wasm target writes agents/tools/backends; capabilities are WIT packages, versioned independently (`nine:runtime@0.1.0`); the daemon ships one runner, not N integrations |
| **Scalable** | Instances are cheap (measured ~70 ms wasip1 / ~30 ms wasip2 cold), memory-capped, crash-contained in the runner; the runner already hosts many instances — the platform scales by adding instances, not processes |
| **Secure** | Capability-as-import: a module only holds what its world declares; per-call enforcement stays daemon-side; a trapping module kills only its instance; tool exports are mediated by the dispatcher with provenance |

Honest costs:

- **Two transports during migration.** The NDJSON bridge (`spec/contracts/wire-protocol.md`)
  keeps serving existing wasip1 agents until their worlds are migrated; WIT
  imports land alongside it in the same runner.
- **Hot path must not cross the boundary for the daemon itself.** The daemon's
  own store access stays native; only *module* calls cross into the runner.
  Journal append (100 ms flush) and per-turn reads are host calls at µs cost —
  acceptable, but the latency budget is measured before P1, not assumed.
- **Observability.** NDJSON is line-inspectable; WIT calls are not. The host
  logs every capability call to the journal at the runner boundary, so the
  trace exists in one place.
- **wasip2 needs TinyGo** (stock Go has no wasip2 target — already accepted in
  `adr/wasm-agents.md`); wasip1 core modules keep the regular Go compiler.

## 4. Trust model and security

A Wasm module is **untrusted code**. It can trap, burn CPU or memory, attempt a
capability it was not granted, or export malicious tool schemas to other agents.
The model has one answer per threat:

| Threat | Mitigation |
|---|---|
| Trap / resource burn | Memory cap per instance (`MaxMemoryMB`); a trap kills only the instance, the runner restarts it; CPU bounded by the runner's scheduler |
| Asking for a capability it was not granted | Impossible at instantiation: the world declares the imports, the linker refuses anything else. Granting is per instance, per module kind |
| Abusing a granted capability | Per-call enforcement daemon-side (authorizer, roles, grants) — access is structural, permission is checked on every call |
| Malicious exported tool schema/handler | Dispatcher validates schemas at registration; provenance (`module:<name>#<tool>`) on every call; output size-capped and spilled by reference (`adr/tool-output-spill.md`); injection-framing guards from `adr/orchestrator-board.md` |
| Reading another module's data | Store namespaces are scoped per grant; no module receives another's namespace handle |
| Exfiltration via network/FS | WASI defaults: no network, no FS beyond preopened dirs; object-store access only via the mediated `nine:runtime/objectstore`; credentials host-injected, never present in a module's environment |
| Module-to-module calls bypassing policy | Not possible: no direct instance links; everything crosses the daemon (invariant 4) |

## 5. Agent-authored Wasm tools, fronted by MCP

Agents can safely **generate and run their own tools**: tool code is untrusted,
so it runs as a Wasm instance with gated capabilities — never as a subprocess
with ambient authority. The MCP front keeps the call path uniform: agents call
everything through the dispatcher, and the dispatcher routes `wasm_run` to the
runner exactly as it routes any other tool to an MCP server.

Lifecycle:

1. **Write** — the agent writes tool code (Go → wasip1/wasip2, via the existing
   toolchain MCP plugin so the toolchain stays out of the image;
   `adr/wasm-agents.md` `go_run` pattern).
2. **Push to the store** — the compiled module (or source + hash) is stored in
   a shared `tools` namespace, so **every agent on every runtime instance can
   pull and run it** (the Raft-replicated store makes this cross-node for free).
3. **Pull + run** — the runner pulls the module from the store and instantiates
   it with a world built from the caller's **capability grants**: the imports it
   gets are the capabilities it may use, enforced per call daemon-side.
4. **Call MCP tools from Wasm** — a tool's world imports `nine:runtime/tools`;
   the runner satisfies it by forwarding to the daemon's dispatcher, which
   routes to MCP servers with the *caller's* grants applied. A Wasm tool never
   opens a socket itself.

*Runner topology: decided (§9.6) — one shared runner for agents and untrusted
tools, each instance memory-capped; the storage MCP front keeps its own child
(§6). Provenance on every run: `tool:<hash>#run`, journaled at the host
boundary.*

## 6. Storage as an MCP server, not a module

Storage is **just another MCP server**: a thin MCP front over the store engine,
run in its **own supervised child process** — separate from the shared agent
runner, so a runner crash or a runaway agent instance cannot take the store down.
The daemon holds no SQLite file; it calls storage over MCP like any other tool,
with the **authorizer and quotas applied daemon-side before forwarding** (the
`[processes]` SQL surface especially: every statement is policy-checked first).

- Single node: the MCP front serves a local SQLite engine (default, WAL).
- Distributed: the MCP front serves a **Raft-backed store** (§7) — any node's
  front accepts calls, writes go to the leader, reads are local at configurable
  staleness; remote deployments point the MCP client at the cluster.
- The `nine:runtime/store` import agents see is unchanged — the runner forwards
  it to the daemon, which calls the storage MCP server. Agents never touch the
  storage process directly.

## 6a. Cross-instance agent messaging rides the store

Agents on different runtime instances talk to each other through the store
itself: messages are rows in a shared namespace (the `queued_messages` /
`report_to` machinery of `adr/process-sessions.md`, extended across nodes).
Because the store is Raft-replicated (§7), a message posted by an agent on node
A is visible to an agent on node B; delivery uses the durable-cursor mechanism
of `internal/subscribe`. During a partition, cross-node messages queue locally
and deliver on heal — local agents never stall. No separate bus protocol.

## 7. Truly distributed: Raft consensus + event mesh

A single-writer design scales reads but not writes. For a truly distributed
Nine, the store needs **consensus**. The platform model absorbs this: agents'
`nine:runtime/store` import does not change — what changes is the engine behind
the storage MCP front (§6). The event mesh (gossip for the journal and presence) is a **deferred
alternative** (§8), not part of v1:

| Layer | Mechanism | Consistency | Carries |
|---|---|---|---|
| **Consensus layer (v1)** | Raft cluster of store nodes (rqlite-style: embedded Raft + SQLite per node, or hashicorp/raft driving modernc) | CP, linearizable writes; automatic leader failover; no split-brain by construction | Everything: KV memory, conversations, goals, workflows, the `[processes]` SQL database, and the event journal |
| Event mesh (deferred) | Gossip between nodes (libp2p gossipsub or NATS-style bus) | AP, at-least-once, dedup by event id, merge on heal | Journal, subscriptions (`internal/subscribe`), HITL, presence — only if a measured need appears |

Decisions:

- **Any node accepts a store write**: the full path is module →
  `nine:runtime/store` import → local daemon → storage backend → Raft leader
  (redirect or proxy). Multi-writer is real: all nodes are writers, Raft
  orders them. Followers serve reads at a configurable staleness.
- **V1: the journal goes through Raft with everything else** — one mechanism,
  total order for free, no merge semantics to get wrong. The deferred mesh
  (§8) would replace the journal path only when latency or partition tolerance
  is measured to matter.
- **Snapshots stay local**: `internal/backup` already covers offline
  snapshots and restore (`internal/cli/restore.go`); S3 shipping is deferred
  until multi-node exists (§8).
- **Credentials stay host-side**: cluster join via mTLS or a join token; mesh
  links encrypted; a storage-backend module reaches any object store only
  through the mediated `nine:runtime/objectstore` resource, so keys never
  enter a Wasm module.
- **Membership**: static seed list in config plus join through the Raft layer;
  no external discovery service in v1.

Failure modes to design for: a partitioned minority serves reads but not writes
(CP) — its journal appends queue locally and commit on heal through Raft; a
deposed leader's in-flight writes are rejected by Raft fencing (term numbers);
cold start = local snapshot restore (`internal/backup`), then Raft catch-up.

Alternatives weighed:

| Option | Verdict |
|---|---|
| Raft for everything (store + journal) | **Adopted for v1** — one mechanism, total order, no merge semantics |
| Single-writer lease + S3 sync | Rejected as the primary: single-writer caps write throughput and lease expiry under partition needs careful fencing |
| Pure mesh/CRDT for everything | Rejected: the `[processes]` SQL database needs a real query engine with linearizable writes; CRDTs cannot back arbitrary SQL. The mesh survives only as a deferred journal/presence layer |
| External datastore (Postgres cluster, etcd) | Rejected: adds an operator-managed dependency Nine exists to avoid; the backend stays embeddable |

## 7b. Multi-instance daemons: stateless controllers over the shared store

A single daemon is a single point of failure for the **control plane**
(dispatcher, LLM queue, scheduler) — not for data, which lives in the Raft
store. The fix is to make daemons **interchangeable**: N instances, no owner of
anything, coordinated only through the store.

- **Session affinity**: each session gets an `owner_daemon` row at creation.
  Any daemon serves the API/UI and routes (or proxies) by session id to the
  owner; new sessions are allocated round-robin / least-loaded from presence
  heartbeats. Dispatcher and LLM-queue load partitions by session, so control
  throughput scales linearly with daemon count.
- **Statelessness**: a daemon keeps nothing authoritative in memory. On crash
  it restarts, re-reads its sessions from the store, and resumes turns from the
  last journaled checkpoint (the `nine replay` machinery proves the journal is
  sufficient). Only in-flight turns are lost.
- **Presence and singleton roles**: node presence is heartbeat rows in the
  store; roles that must run once (cron/scheduler for periodic goals) are
  claimed with a lease row (conditional write, expiry on crash) — exactly one
  daemon holds it, another takes over on failure. Membership stays a static
  seed list; no external discovery service.
- **Local authorization, distributed policy**: grants are store rows; each
  daemon and its runner cache per-(caller, capability) decisions and
  invalidate via the subscribe cursor on change. Every decision is journaled,
  so enforcement is edge-local while the audit trail stays complete.
- **Runner scales with the daemon**: each instance spawns its own local
  wasm-runner from the embedded binary (remote runner stays deferred, §8).

Net topology: **N interchangeable daemons (control plane) → shared Raft store
(data plane) → per-daemon runners (execution) → MCP servers (tooling/storage)**.
The only coordination mechanisms are Raft and store leases.

## 8. Phasing

P0 is deliberately a **single-capability spike**, not the full WIT surface: the
riskiest unknown is the host-call round-trip on the hot path, so it is measured
first, with a hard gate, before anything else is built on it.

| Phase | Work | Behavior change |
|---|---|---|
| P0 | Spike: WIT package `nine:runtime/journal` only + `spec/contracts/wasm-platform.md`; runner linker satisfies the import by forwarding to the daemon; host-boundary journal logging. **Gate: p99 host round-trip < 1 ms** (journal flush budget is 100 ms) | none |
| P1 | Agent world extended with `llm`/`store`/`tools` imports; NDJSON bridge kept as fallback. **Bridge retires when** all shipped agent modules run WIT worlds and the `adr/wasm-agents.md` parity gate is green | opt-in per agent module |
| P2 | Storage as MCP server in **its own supervised child** (not the shared agent runner — a runner crash must not take the store down): `Store` seam in `internal/memory`, Raft-ready backend behind an MCP front; plus the `wasm_run` MCP front for agent-authored tools (§5). Swap/migration tooling only when a second backend exists | opt-in |
| P3 | Distributed consensus: `raft` storage backend (§7) — Raft cluster of store nodes, any node accepts writes via leader redirect, follower reads at configurable staleness | opt-in, multi-node |

**Deferred — deliberately not in this ADR's scope** (each earns its place only
when a measured need exists):

| Item | Why deferred |
|---|---|
| Long-lived tool-provider modules (`nine:tools/provide` export world) | Replaced by run-on-demand Wasm tools via `wasm_run` (§5); operator plugins stay MCP subprocesses (`adr/modular_nine.md`) |
| Event mesh / gossip for the journal (§7) | V1 journal rides Raft; mesh only after a measured latency or partition-tolerance need |
| S3 snapshot/DR shipping | `internal/backup` already covers offline snapshots; S3 shipping waits for multi-node |
| WIT multi-version linking in one runner | Design input when a second `nine:runtime` version actually exists, not before |
| Remote runner | Already deferred in `adr/wasm-agents.md`; not reopened here |

## 9. Open questions

1. WIT vs NDJSON for the *agent* hot path: **decided by the P0 gate** — if the
   p99 host round-trip is < 1 ms, the agent world is extended; otherwise agents
   keep the socket and WIT lands elsewhere first. The NDJSON bridge retires per
   the criteria in §8 (P1).
2. Resource vs plain function imports for `store`/`llm`: **decided 2026-12-18 —
   resources.** Each module gets its own store/queue handle, matching the
   capability-grant model (`adr/capability-grants.md`).
3. Cross-instance calls: always through the daemon — the dispatcher stays the
   single choke point. Decided.
4. One Raft group or two: **decided 2026-12-18 — one group, two databases
   inside it.** Single failover domain and snapshot for `internal/memory` and
   `internal/sqldb`.
5. Handle lifecycle: when a module traps, its store/LLM handles are revoked and
   the instance restarts — but in-flight calls on those handles must fail closed.
   Confirm the runner drains and rejects, never completes, them.
6. Shared vs dedicated runner for untrusted tools (§5): **decided 2026-12-18 —
   one shared runner** hosts agents and tools, each instance memory-capped; the
   storage MCP front keeps its own child (§6).

(WIT multi-version linking and journal-mesh merge order are deferred with their
features in §8 — they are design inputs when those features start, not before.)

## 10. Test plan

- P0: `nine:runtime/journal` compiles (TinyGo `-target=wasip2`); a spike
  component appends events through the daemon; the p99 host round-trip gate
  (< 1 ms) is measured, not assumed; host-boundary logging shows one journal
  entry per capability call.
- P1: the `adr/wasm-agents.md` parity case set passes for a WIT-world agent;
  an NDJSON agent and a WIT agent run side by side on the same daemon (bridge
  fallback works).
- Security: a module whose world lacks `store` fails at link time, not at call
  time; a granted-but-unauthorized call is refused by the daemon and journaled;
  a module's environment contains no credentials.
- P2: the storage MCP front (in its own supervised child) passes the `memtest`
  harness over MCP; `nine trace` second-process reads still work via WAL;
  killing the agent runner leaves the store child serving (process isolation).
  `wasm_run` runs an agent-authored tool with granted capabilities only, refuses
  an ungranted import at instantiation, and the tool's MCP calls carry the
  caller's grants; the module is pulled from the shared `tools` namespace.
- P3: three-node Raft cluster in tests — leader failover mid-write, a
  partitioned minority refuses writes but serves reads, follower read staleness
  is bounded, a deposed leader's commits are rejected (term fencing), a cold
  node restores from a local snapshot then catches up via Raft; and an agent on
  node A's message to an agent on node B is delivered via the replicated store
  (§6a), queued across an induced partition and delivered on heal.
