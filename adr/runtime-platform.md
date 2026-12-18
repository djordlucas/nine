# Design note — The runtime as a Wasm platform

**Status:** **Proposed** (2026-12-18) · **Related:** `adr/wasm-agents.md`,
`adr/agent-processes.md`, `adr/agent-boundary.md`, `adr/modular_nine.md`,
`adr/capability-grants.md`, `spec/contracts/wire-protocol.md`,
`spec/contracts/dispatcher.md`, `cmd/agentwasm/wit/agent.wit` · **Amends:**
`adr/wasm-agents.md` — extends the module world from `wasi:cli`-only to typed
runtime imports; the "daemon never links a Wasm runtime" and "modules are pure
clients" rules become "the runner hosts the platform, the daemon owns policy"

Nine's daemon is today the platform and Wasm modules are its clients: a wasip2
agent component's world is `wasi:cli` alone (`cmd/agentwasm/wit/agent.wit`), and
every runtime capability — LLM queue, tool dispatch, store, journal, HITL — is
reached over a stdio-bridged NDJSON socket (`spec/contracts/wire-protocol.md`).
This note proposes the inversion: **the runtime is the universal platform most
Nine code runs on**. The wasm-runner exposes runtime capabilities as **typed
Wasm imports (WIT resources)**, agents and other modules **consume them as
clients of the platform**, and modules may in turn **export tooling** that the
runtime registers on their behalf. One execution model for agents, tools and —
as one capability among several — pluggable storage backends.

---

## 1. Problem

The module/daemon boundary is a stringly-typed protocol, and the set of things
that can run as modules is fixed:

| Today | Where | Consequence |
|---|---|---|
| Module world = `wasi:cli` only; all Nine capabilities behind an NDJSON socket | `cmd/agentwasm/wit/agent.wit`, `spec/contracts/wire-protocol.md` | The contract is JSON fields checked by test, not by the linker; every new capability is a new message type on both sides |
| Policy enforced by inspecting messages daemon-side | dispatcher, authorizer | Correct, but the module holds *access* to everything on the socket and only *permission* is filtered — the boundary is not structural |
| Only agent loops are modules; tools/plugins are subprocess MCP servers | `adr/modular_nine.md`, `adr/wasm-agents.md` | Two execution models (wasm modules vs subprocess plugins) for the same job: running sandboxed code |
| The store is owned by the daemon as a special case | `adr/agent-processes.md` | Storage is not a platform capability, so it cannot be a module — the swappable-backend idea has no home |
| Wire traffic is inspectable NDJSON | `wire-protocol.md` | Good for debugging; WIT host calls need equivalent tracing at the boundary |

## 2. Decision

The wasm-runner becomes the **host of the runtime platform**: it satisfies
the imports in a module's world by calling into the daemon, and it mediates
everything a module can do. Three kinds of module, one model:

| Module kind | World imports (runtime capabilities) | World exports |
|---|---|---|
| **agent** | `nine:runtime/llm`, `nine:runtime/store` (scoped namespace), `nine:runtime/journal`, `nine:runtime/tools` (allowlist), `wasi:cli` | `wasi:cli/run` |
| **tool provider** | whatever its tools need (`store`, `llm`, FS preopens) | `nine:tools/provide` — the tool schemas + handlers the runtime registers in the dispatcher |
| **storage backend** | `nine:runtime/...` none — it *is* the backing engine, given a preopened dir | `nine:store/backend` — the `Store` implementation the daemon calls through |

```wit
package nine:runtime@0.1.0;

interface llm     { resource queue { submit: func(req: string) -> result<string>; } }
interface store   { resource kv { get: func(ns: string, key: string) -> result<list<u8>>;
                                put: func(ns: string, key: string, val: list<u8>); } }
interface journal { append: func(ev: string); }
interface tools   { call: func(name: string, input: string) -> result<string>; }
// ... fs (preopened dirs), hitl, process control

world agent {
  include wasi:cli/imports@0.2.12;
  import llm; import store; import journal; import tools;
  export wasi:cli/run@0.2.12;
}

world tool-provider {
  import store; import llm;
  export nine:tools/provide@0.1.0;   // module exposes tooling to agents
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
4. **Module-exported tools enter only through the dispatcher**: the runtime
   registers them with provenance and the exporting module's grants; agents
   cannot call a module directly, only via `tools.call` mediated by the
   dispatcher (guards from `adr/orchestrator-board.md` — injection framing,
   duplicate and bound checks — apply unchanged).

## 3. Why this shape

| Goal | How the platform model serves it |
|---|---|
| **Flexible** | Any language with a Wasm target writes agents/tools/backends; capabilities are WIT packages, versioned independently (`nine:runtime@0.1.0`); the daemon ships one runner, not N integrations |
| **Scalable** | Instances are cheap (measured ~70 ms wasip1 / ~30 ms wasip2 cold), memory-capped, crash-contained in the runner; the runner already hosts many instances — the platform scales by adding instances, not processes |
| **Secure** | Capability-as-import: a module only holds what its world declares; per-call enforcement stays daemon-side; a trapping module kills only its instance; tool exports are mediated by the dispatcher with provenance |

Honest costs:

- **Two transports during migration.** The NDJSON bridge (`wire-protocol.md`)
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

## 4. Module-exported tooling

A tool-provider module exports `nine:tools/provide`: its tool schemas plus a
handler entrypoint. The runner registers them in the daemon's dispatcher as
tools with provenance (`module:<name>#<tool>`), scoped to the exporting module's
grants. Calls arrive via `tools.call`, are dispatched by the daemon (authorizer
and role checks first), and are executed by calling *back into* the module
instance — the runner bridges the call over the instance. This replaces the
subprocess-plugin tier (`adr/modular_nine.md`) with modules on the same
platform, and gives agents tooling authored in any Wasm-target language.

## 5. Storage as one capability

The swappable-backend idea (previous draft of this note) folds in as the third
module kind: a **storage backend** is a module exporting `nine:store/backend`,
instantiated with a preopened directory and a memory cap, while the daemon —
not the module — keeps the authorizer and quotas. The default remains native
SQLite in-process; a wasm or remote backend is an opt-in swap through the same
platform. The store stops being a special owner and becomes a resource like any
other.

## 6. Distributed nodes: S3-synchronized storage

Scalability beyond one node means the store must synchronize across daemons.
The platform model absorbs this cleanly: **the `nine:runtime/store` import does
not change** — what changes is the backend behind it. A distributed deployment
runs N daemon nodes, each with a local SQLite (WAL) as its hot store, plus an
S3-compatible object store as the synchronization layer (litestream-style:
the writer streams WAL frames to S3; replicas restore and tail the stream).

| Concern | Decision |
|---|---|
| Writer coordination | Single writer at a time via a **lease object** in S3 (conditional `PUT` / `if-none-match`); on crash the lease expires and another node takes over. No split-brain by construction |
| Session locality | A conversation/process session is pinned to the node that created it, so concurrent writes to the same rows are rare; remaining conflicts resolve last-writer-wins per key with version metadata |
| Event journal | Append-only — a natural S3 fit; conditional appends prevent lost updates, and every node's journal converges |
| Credentials | S3 credentials live daemon-side, host-injected (`adr/tool-facilities.md` pattern); a storage-backend module reaches the object store only through a mediated `nine:runtime/objectstore` resource, so keys never enter a Wasm module |
| Encryption | SSE-KMS or client-side; the store file never leaves a node unencrypted |
| Membership | Static node list in config; no discovery service in v1 |
| Backup | Continuous instead of point-in-time: `internal/backup` stays for offline snapshots, the S3 stream is the live replication |

Failure modes to design for: replica lag (read-your-writes only on the writer
node), lease expiry during a network partition (the old writer must fence
itself — check the lease before every commit batch), and cold start of a new
node (full restore from S3, then tail).

## 7. Phasing

| Phase | Work | Behavior change |
|---|---|---|
| P0 | WIT packages `nine:runtime/*`, `nine:tools/provide`, `nine:store/backend`; runner linker satisfies imports by forwarding to the daemon; host-boundary journal logging | none |
| P1 | Agent world extended with `llm`/`store`/`journal` imports; NDJSON bridge kept as fallback; parity gate from `adr/wasm-agents.md` applies | opt-in per agent module |
| P2 | Tool-provider module kind; dispatcher registration with provenance and grants; wasip1 agent migration off the socket | opt-in |
| P3 | Storage-backend module kind (wasm-sqlite via pure-Go modernc in a preopened dir); swap/migration tooling through the backend interface | opt-in |
| P4 | Subprocess plugins migrated to tool-provider modules; remote runner (deliberately deferred in `adr/wasm-agents.md`) reconsidered only after P0–P3 | none by default |
| P5 | Distributed: `s3-sync` backend (§6) — WAL streaming to S3, lease-based single writer, replica restore+tail, fencing on partition | opt-in, multi-node |

## 8. Open questions

1. WIT vs NDJSON for the *agent* hot path: extend the world, or keep the socket
   for agents and use WIT only for tool providers and backends? Leaning: extend
   the world, keep the bridge as fallback during P1.
2. Resource vs plain function imports for `store`/`llm`: resources carry
   per-instance scoping (one store handle per module); plain functions are simpler.
   Resources match the capability-grant model (`adr/capability-grants.md`).
3. Cross-instance calls: may a tool-provider module call another module
   directly via the linker, or always through the daemon? Always through the
   daemon — the dispatcher stays the single choke point.
4. Latency budget for journal append and per-turn store reads over WIT host
   calls — measured in P0 before any agent migrates.

## 9. Test plan

- P0: WIT packages compile (TinyGo `-target=wasip2`); a spike component imports
  `nine:runtime/store` and round-trips a key through the daemon authorizer.
- P1: the `adr/wasm-agents.md` parity case set passes for a WIT-world agent;
  host-boundary logs show one journal entry per capability call.
- P2: a TinyGo tool-provider's exported tool appears in the roster with
  provenance, is callable by an agent, and is refused when outside the caller's
  grants; a trapping provider kills only its instance.
- P3: wasm-sqlite backend passes the `memtest` harness behind the backend
  interface; `nine trace` second-process reads still work via WAL.
- P5: two nodes against one S3 bucket (minio in tests) — writer failover after
  lease expiry, replica convergence of the journal tail, fencing (a partitioned
  old writer's commits are refused), and read-your-writes on the writer node.
