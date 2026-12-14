# Running agents as Wasm modules

Nine can run sub-agent loops as **Wasm modules** instead of OS child processes. The
daemon stays the single owner of the store, the LLM queue and the approval gates — a wasm
worker speaks the exact same wire protocol as a process worker, bridged by a small
`wasm-runner` child (design: `adr/wasm-agents.md`).

## Quick start

```toml
# nine.toml
[agents]
spawn = "wasm"          # "goroutine" (default in-process) | "process" | "wasm"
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
assets from a `-tags wasmassets` build. Set `NINE_WASM_RUNNER=off` to fall back to
`spawn = "process"` at runtime.

## How it works

```
daemon ──unix socket── wasm-runner ──stdio FIFOs── wasm module (agent loop)
                │                                        │
                │         wasmtime (wasip1 | wasip2)      │
                └────────────────────────────────────────┘
```

- The module is the **same worker loop** as `nine agent-worker` (`internal/worker`),
  compiled with `GOOS=wasip1 GOARCH=wasm` (wasip2 components via TinyGo 0.45).
- WASI has no sockets, so the runner bridges the daemon's worker socket to the module's
  stdin/stdout — one NDJSON protocol message per line, in both directions.
- The runner is spawned with `--agent-id/--role/--parent` exactly like the process
  worker and forwards them as the module's argv.
- Every tool call and the LLM call are forwarded to the daemon over the socket; the
  daemon's dispatcher stays role-scoped and gated.

## Performance note

Measured on an M-series Mac (2026-12): a full worker task round-trip (register → task →
LLM call → result) takes **~0.02 s as a process child vs ~0.55 s as a wasm module** —
the difference is dominated by instantiating the ~8 MB module under wasmtime, not by
per-RPC overhead (each protocol message is a cheap line of JSON either way). Prefer
`spawn = "process"` when spawn latency matters; use `"wasm"` when sandboxing does.

## go_run — sandboxed Go execution

The gated `go_run` tool lets a model write a Go program, compile it to a wasm module and
run it inside the runner (`--oneshot` mode, inherited stdio, exit code propagated).
Compilation is delegated to an optional **go-toolset MCP plugin**, so no Go toolchain
ships in the nine image. Enable it like any gated tool per role.
