# Design note — Swappable storage backends, Wasm as one backend kind

**Status:** **Proposed** (2026-12-18) · **Related:** `adr/wasm-agents.md`,
`adr/agent-processes.md`, `adr/process-sessions.md`, `adr/modular_nine.md`,
`adr/event-log.md` (superseded in part: written against PostgreSQL) · **Amends:**
the "daemon is the single owner of the SQLite store" invariant in
`adr/agent-processes.md` §1 and `adr/wasm-agents.md` — partially, and only for
backends that opt in; see §2 and §6

Nine's persistent state — key-value memory, files, vectors, conversations,
goals, workflows, the plugin registry, the session event journal
(`internal/memory`) and the per-instance `[processes]` database
(`internal/sqldb`) — is written by ~100 call sites straight into one embedded
SQLite file owned by the daemon process. This note proposes a **`Store`
interface behind `internal/memory`** so the backend is swappable, with **three
backend kinds**: the current SQLite implementation in-process (the default,
unchanged), a **Wasm module hosted in the existing wasm-runner child**, and —
later — a remote backend over the network. The goal is a Nine that is
**flexible** (pick a backend per deployment), **scalable** (multi-process writers,
eventually multi-daemon) and **secure** (policy enforced host-side; backend
code sandboxed; the store file never exposed to agent modules).

---

## 1. Problem

Storage is woven into the daemon, so no deployment can choose a different one:

| Today | Where | Consequence |
|---|---|---|
| `memory.Open(cfg.DatabasePath())` opens one SQLite file, fail-fast, owned by the daemon | `internal/memory/db.go`, wired in `adr/architecture-wiring.md` | No Postgres, no remote store, no encrypted store, no second writer |
| `sqldb.Open` opens a second SQLite file for `nine:sql` | `internal/sqldb/sqldb.go` | Same coupling, plus a second policy surface |
| ~100 call sites reach `memory.Store` directly | across `internal/agent`, `internal/workflow`, `internal/memory` | Any backend swap touches all of them unless there is one seam |
| WAL + `busy_timeout` admit second-process *readers* only (`nine trace`, `nine replay`) | `internal/memory/db.go` `writeDSN` comment | Read-only concurrency; writers remain single-process |
| The event journal flushes every 100 ms and conversations read on every turn | `internal/memory/journal_state.go`, agent loop | The store is on the hot path; any transport must be cheap per call |
| `adr/event-log.md` was designed against PostgreSQL and marked superseded | `adr/event-log.md` | The multi-backend ambition existed and was abandoned with the store choice |

## 2. Decision

Introduce one seam — a `Store` interface in `internal/memory` — and make the
backend a **config-selected implementation** of it. Three kinds:

| Kind | Where it runs | Transport | Status |
|---|---|---|---|
| `native-sqlite` (default) | in the daemon process, exactly as today | none — direct calls | shipped behavior, re-homed behind the interface |
| `wasm` | a module instance in the existing **wasm-runner child** (`wasmrunner/main.go`), memory-capped, one instance per store | NDJSON over the runner bridge (wasip1) or a WIT interface (wasip2 component) | proposed |
| `remote` | another host | a versioned wire protocol (MCP-style) | later; the interface must not preclude it |

Two invariants survive the change:

1. **The daemon never links a Wasm runtime.** Wasm backends run in the wasm-runner
   child exactly as agent modules do today (`adr/wasm-agents.md`); the rule is
   kept, not bent.
2. **The daemon stays the enforcement point.** The authorizer
   (`internal/sqldb/policy.go`), roles, capability grants and journaling stay
   host-side: SQL is inspected *before* it is forwarded to the backend. What
   moves into a Wasm backend is durable *execution*, not policy.

## 3. The interface

Sketch — the exact method set is the P0 work; this is the shape:

```go
// Store is all persistent Nine data. One implementation per backend kind.
type Store interface {
	// KV namespace: memory, files, vectors, plugin registry.
	Get(ctx context.Context, ns, key string) ([]byte, error)
	Put(ctx context.Context, ns, key string, val []byte) error
	Delete(ctx context.Context, ns, key string) error
	List(ctx context.Context, ns, prefix string) ([]string, error)

	// Conversations, goals, workflows, jobs: typed tables on top of the above,
	// unchanged for callers.

	// The [processes] database: raw statements, always through the authorizer.
	Exec(ctx context.Context, stmt string, args ...any) (Result, error)
	Query(ctx context.Context, stmt string, args ...any) (Rows, error)

	// The event journal: append-mostly, flushed every 100 ms.
	AppendEvent(ctx context.Context, ev Event) error

	// Lifecycle: schema migrations, backup/restore, close.
	Migrate(ctx context.Context) error
	Backup(ctx context.Context, w io.Writer) error
	Close() error
}
```

Design rules for the interface:

- **Transactions and streaming are explicit.** `Exec`/`Query` results are
  bounded (`sqldb.MaxRows` today); a backend that cannot stream large results
  spills to the store and returns a reference, as `tool-output-spill` already
  does.
- **Every statement crosses the authorizer first**, in the daemon, before any
  backend sees it. A Wasm backend receives already-authorized operations; it is
  a dumb executor with a capability (a preopened directory), not a policy point.
- **The interface is transport-agnostic**: `native-sqlite` calls it in-process;
  the `wasm` kind serializes the same calls over the runner bridge. Method set
  and semantics do not change per kind.

## 4. The Wasm backend

A Wasm storage backend is a module compiled like agent modules (regular Go
compiler → wasip1, or TinyGo → wasip2 component) and hosted by the existing
wasm-runner child, **separate from agent module instances**, with its own
memory cap. Because `modernc.org/sqlite` is pure Go, a wasip1 Go module can
embed the same SQLite engine with the database file in a **preopened
directory** — so the wasm-sqlite backend is a real option, not a rewrite.

Capabilities granted to a backend module, and nothing more:

| Capability | Mechanism | Why |
|---|---|---|
| The store file(s) | WASI preopened dir, host path from config | the only FS access; `nine trace`/`nine replay` keep working via WAL |
| Linear memory cap | runner `MaxMemoryMB` | a buggy backend cannot exhaust the host |
| No network, no process spawning, no env | WASI defaults | a storage backend has no legitimate need for them |

A crash or trap in the backend is contained in the runner child and restarts
the instance; the daemon's in-flight calls fail closed (errors, not partial
state). Agent modules never receive the store capability — the boundary
between "code that runs sandboxed" and "data that is stored" is structural.

## 5. Flexibility, scalability, security — what each kind buys

| Goal | native-sqlite | wasm | remote |
|---|---|---|---|
| Flexible | baseline | swap in any engine/language (encrypted store, KV store, sqlite-in-wasm) without recompiling Nine | central store shared by several daemons |
| Scalable | single-writer, concurrent readers (WAL, today) | single-writer per daemon, contained and restartable | multi-writer coordination moves to the server |
| Secure | authorizer in-process, no boundary | authorizer host-side + wasm sandbox + preopened-dir-only FS + memory cap | authorizer host-side + TLS + auth token; the wire protocol must carry no policy |

Honest costs: every store call on a wasm/remote backend crosses a process
boundary (wasmtime host calls are microseconds — acceptable; the journal's
100 ms flush budget is fine). SQLite *inside* the guest does I/O through WASI
fd calls and will be slower than native modernc, so **the default stays
native** and wasm backends are for when the backend's properties (isolation,
language, encryption) outweigh the tax. Schema migrations and backup/restore
(`internal/backup`, `internal/cli/restore.go`) must be backend-neutral: they
operate through the interface, not the file.

## 6. What this amends

`adr/agent-processes.md` and `adr/wasm-agents.md` name the daemon "single
owner of the SQLite store". With a non-default backend, ownership of the
*file* moves to the backend (the wasm-runner child or a remote host) while
ownership of *policy* stays in the daemon. The invariant that actually
matters — one enforcement point for roles, grants, journaling and the
authorizer — is preserved by rule 2 in §2. The default configuration changes
nothing: same file, same process, same behavior.

## 7. Phasing

| Phase | Work | Behavior change |
|---|---|---|
| P0 | Extract the `Store` interface in `internal/memory`; re-home the SQLite impl behind it; all ~100 call sites unchanged semantically | none |
| P1 | `[storage] backend = "native-sqlite" \| "wasm"`, default native; config schema bump; refuse unknown backends at load | none by default |
| P2 | Wasm backend contract (NDJSON wasip1 first, WIT when a second backend exists); one `wasm-sqlite` backend (Go wasip1 + modernc + preopened dir) hosted in the runner; memcap wiring | opt-in |
| P3 | Swap/migration tooling: export from one backend, import to another, drain in-flight ops, verify counts; `nine` CLI verbs | opt-in |
| P4 | Remote backend protocol + auth; multi-daemon coordination story | later |

## 8. Open questions

1. Does `sqldb` (the `[processes]` database) sit behind the same `Store`, or a
   narrower `SQLStore`? One interface is simpler; two matches the two policy
   surfaces. Leaning: one, with the authorizer as a decorator.
2. Where do quotas (`max_page_count`, `MaxRows`) live for a wasm backend —
   host-side on the forwarded statements, or guest-side on the file? Both, but
   host-side first: the daemon must be able to refuse regardless of backend.
3. Backup format: SQLite backup API (file-level) vs logical export through
   the interface. Logical is portable across backends; file-level is faster.
   Needed for P3 either way.
4. Hot-path latency budget: measure wasm-runner round-trip vs in-process call
   on the journal append before committing to wasm as more than an opt-in.

## 9. Test plan

- P0: full existing suite green with zero diff in behavior; `memtest` harness
  passes against the interface.
- P1: config load tests — unknown backend refused; default unchanged.
- P2: wasm-sqlite backend passes `memtest` over the bridge; runner restart
  mid-write fails closed; memcap trap kills only the backend instance;
  concurrent `nine trace` read during daemon writes (WAL) still works.
- P3: export/import round-trip native → wasm → native with row-count and
  journal-tail verification.
