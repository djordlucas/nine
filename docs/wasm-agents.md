# Running agents as Wasm modules

Nine can run sub-agent loops as **Wasm modules** instead of OS child processes. The
daemon stays the single owner of the store, the LLM queue and the approval gates — a wasm
worker speaks the exact same wire protocol as a process worker, bridged by a small
`wasm-runner` child (design: `adr/wasm-agents.md`).

## Quick start

```toml
# nine.toml
[agents]
spawn = "wasm"          # the only spawn mode (process/goroutine were removed)
max_memory_mb = 512     # linear-memory cap per wasm worker instance
```

Build the artifacts once:

```sh
make build-wasm        # dist/agent-wasip1.wasm + dist/agent-wasip2.wasm (needs TinyGo for wasip2)
make build-runner      # dist/nine-wasm-runner (needs libwasmtime, e.g. brew install wasmtime)
make build-wasmassets  # embeds runner + modules into the nine binary (-tags wasmassets)
```

Resolution order for the runner and module at spawn time: `NINE_WASM_RUNNER_BIN` /
`NINE_WASM_AGENT_MODULE`, then the files next to the `nine` binary, then the embedded
assets from a `-tags wasmassets` build.

## Security note on the artifacts

The runner binary and agent module are resolved as `NINE_WASM_RUNNER_BIN` /
`NINE_WASM_AGENT_MODULE`, then next to the `nine` binary, then the embedded
`-tags wasmassets` copies. Embedded copies are materialized into a private
`0700` directory as a read-only `0500` binary — never a loose file in the shared
temp dir. An on-disk runner that is group/world-writable is logged as a warning
at startup, since swapping it would hand the swapper the daemon's worker socket.

## How it works

```
daemon ──unix socket── wasm-runner ──stdio FIFOs── wasm module (agent loop)
                │                                        │
                │         wasmtime (wasip1 | wasip2)      │
                └────────────────────────────────────────┘
```

- The module is the **same worker loop** (`internal/worker`) that the daemon runs
  compiled with `GOOS=wasip1 GOARCH=wasm` (wasip2 components via TinyGo 0.45).
- WASI has no sockets, so the runner bridges the daemon's worker socket to the module's
  stdin/stdout — one NDJSON protocol message per line, in both directions.
- The runner is spawned with `--agent-id/--role/--parent` exactly like the process
  worker and forwards them as the module's argv.
- Every tool call and the LLM call are forwarded to the daemon over the socket; the
  daemon's dispatcher stays role-scoped and gated.

## Performance note

Measured on an M-series Mac (2026-12): a full worker task round-trip (register → task →
LLM call → result) takes **~0.55 s** — dominated by instantiating the ~8 MB module
under wasmtime, not by per-RPC overhead (each protocol message is a cheap line of
JSON). Wasm is the only mode: the ~0.02 s process child was removed by architecture
decision.

## go_run — sandboxed Go execution

The gated `go_run` tool lets a model write a Go program, compile it to a wasm module and
run it inside the runner (`--oneshot` mode, inherited stdio, exit code propagated).
Compilation is delegated to an optional **go-toolset MCP plugin**, so no Go toolchain
ships in the nine image. Enable it like any gated tool per role.

## wasm_run — agent-generated tools

`wasm_run` (adr/wasm-agent-tools.md) generalizes `go_run` into a tool-authoring front: a
model writes Go source, the daemon compiles it via the go-toolset plugin, stores the
module and source hash-addressed (`tools:<hash>` / `toolsrc:<hash>`) in the shared
registry store, and runs it in a per-call wasm-runner child in `--tool` mode. Inside the
module, NDJSON lines on stdout are tool→tool calls bridged back to the daemon's
dispatcher, each checked against the caller's allowlist and live capability grants and
journaled when refused. Every run is journaled as `tool_run` with provenance
`tool:<hash>#run`; revocation is a tombstone. The operator surface (list / inspect /
source / sandboxed run / revoke) is the `wasm_tools` daemon verb and the `/wasm-tools`
REST endpoints, shown in the web UI under Builder › Tools › Generated (Wasm). The
built-in `wasm-tools` skill teaches models the flow.
