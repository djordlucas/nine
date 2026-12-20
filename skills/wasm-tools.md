---
name: wasm-tools
description: Generate your own tools as Wasm — write Go, compile via the toolchain, store by hash, run sandboxed with wasm_run, call tools from inside, request capabilities when gated
tags: [wasm, wasm_run, tools, tool-authoring, capabilities, compile, sandbox]
---

## Generating Wasm tools

You can write your own tools as small Go programs, compile them to Wasm, and run them sandboxed — all through one tool, `wasm_run` (adr/wasm-agent-tools.md). Every run goes through the daemon's dispatcher, is checked against your grants, and is journaled with provenance. Use this when a task needs a capability no shipped tool has.

### The flow

1. Write the tool's Go source (`package main`, world `wasm-tool` — see below).
2. Call `wasm_run` with `source`: the daemon sends it to the toolchain MCP plugin (go-toolset), which compiles it to a Wasm module, hashes it (sha256), stores the module in `tools:<hash>` and the source in `toolsrc:<hash>`, then runs it.
3. Or call `wasm_run` with `hash` to run an already-stored tool, and `input` (a JSON string) as its run input.
4. Read a stored tool's source any time with the `toolsrc:<hash>` namespace; modify = write new source and push as a **new** hash — stored entries are immutable, provenance never rewrites.

```json
{"source": "package main\n...", "input": "{\"n\": 3}", "timeout_seconds": 60}
```

### Writing the module (world `wasm-tool`)

The module is plain Go compiled for WASI. Its stdout is its output, except lines that are NDJSON tool calls — those are bridged to the daemon's dispatcher and answered inline:

```go
package main

import (
	"encoding/json"
	"fmt"
	"os"
)

func call(id int, name string, args any) (string, error) {
	b, _ := json.Marshal(map[string]any{"id": id, "call": map[string]any{"name": name, "args": args}})
	fmt.Println(string(b))
	var reply struct {
		ID     int    `json:"id"`
		OK     bool   `json:"ok"`
		Result string `json:"result"`
		Error  string `json:"error"`
	}
	if err := json.NewDecoder(os.Stdin).Decode(&reply); err != nil {
		return "", err
	}
	if !reply.OK {
		return "", fmt.Errorf("%s", reply.Error)
	}
	return reply.Result, nil
}

func main() {
	input := os.Getenv("NINE_TOOL_INPUT")
	out, err := call(1, "memory_get", map[string]string{"key": "notes"})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Printf("notes say: %s (input was %s)\n", out, input)
}
```

Rules of the world:

- A tool→tool call is authorized **per call** against your grants: the call must be on your allowlist, and capability kinds (llm, journal, hitl, network) must be granted live. A refused call comes back as an error — handle it, don't retry blindly.
- Filesystem and network are structural: the runner has no preopened directories and no sockets, so a module that needs them fails at link time, not at call time.
- The run has a wall-clock timeout; expiry kills only that run's instance, never the daemon. Module size is capped at 10 MB at push time.
- The run input arrives as a JSON string in the `NINE_TOOL_INPUT` environment variable.

### When a gate blocks you

If a call is refused because a capability is not granted, use the capability-request flow (`capability_request` / the Inbox) to ask the operator; an approved grant takes effect on the running daemon with no restart. Check what is in force with the capability tools before asking.

### Inspecting and revoking

The operator sees every generated tool — metadata, source, run count — under Builder › Tools › Generated (Wasm), can test-run it sandboxed, and can revoke it (a tombstone: the hash can no longer be pulled or run). Revoked and refused runs appear in the journal as `tool_run` / `tool_revoke` events with the `tool:<hash>#run` provenance.
