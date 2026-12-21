import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { newManager } from "../plugin/manager.js";
import type { ServerSpec } from "../mcp/mcp.js";
import type { WasmToolCall, WasmToolRun } from "../agent/register_wasmrun.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { goCompileViaToolset } from "./gorun_compile.js";
import { journalToolRun, wasmRunDeps } from "./wasm_tools.js";
import "./index.js";

// Port of internal/runtime/wasm_tools_integration_test.go. End-to-end over the
// real go-toolset MCP plugin and the wasm-runner child: both binaries are
// built outside the normal build, so the tests skip when they are missing,
// exactly as the Go originals do in CI.

const repo = path.resolve(import.meta.dirname ?? ".", "../../..");
const gotoolset = path.join(repo, "gotoolset");
const runner = path.join(repo, "dist", "nine-wasm-runner");

const integrationAvailable = existsSync(gotoolset) && existsSync(runner);

function integrationIt(name: string, fn: () => Promise<void>): void {
  it(`${name}${integrationAvailable ? "" : " (skipped: runner/toolset binaries not built)"}`, async () => {
    if (!integrationAvailable) {
      return;
    }
    process.env["NINE_WASM_RUNNER_BIN"] = runner;
    await fn();
  }, 180_000);
}

async function integrationDeps(): Promise<[Store, ReturnType<typeof wasmRunDeps>]> {
  const mgr = newManager("");
  await mgr.startMCPServer({ name: "go-toolset", command: gotoolset } as ServerSpec);
  const st = await openTestStore();
  const deps = wasmRunDeps(st, null, goCompileViaToolset(mgr), 256, journalToolRun(st));
  return [st, deps];
}

async function mustPush(deps: ReturnType<typeof wasmRunDeps>, source: string): Promise<string> {
  const [module, format] = await deps.compile!(undefined, source);
  if (module.length === 0 || format === "") {
    throw new Error(`compile returned empty module/format: ${module.length} ${JSON.stringify(format)}`);
  }
  return await deps.push!(undefined, "integration-test", source, module, format);
}

describe("wasm run end to end", () => {
  // A generated tool compiles via the real go-toolset MCP plugin, lands in
  // the hash-addressed store, runs in a real wasm-runner child, and is
  // journaled.
  integrationIt("compiles, stores, runs and journals", async () => {
    const [st, deps] = await integrationDeps();
    const source = `package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
)

func main() {
	var in struct {
		N int \`json:"n"\`
	}
	_ = json.Unmarshal([]byte(os.Getenv("NINE_TOOL_INPUT")), &in)
	f := 1
	for i := 2; i <= in.N; i++ {
		f *= i
	}
	// One tool→tool call over the NDJSON bridge: memory_get on a fixed key.
	call, _ := json.Marshal(map[string]any{"id": 1, "call": map[string]any{"name": "memory_get", "args": map[string]string{"key": "probe"}}})
	fmt.Println(string(call))
	var reply struct {
		OK     bool   \`json:"ok"\`
		Result string \`json:"result"\`
	}
	_ = json.NewDecoder(bufio.NewReader(os.Stdin)).Decode(&reply)
	fmt.Printf("factorial: %d; memory_get ok=%v result=%s\\n", f, reply.OK, reply.Result)
}
`;
    const run: WasmToolRun = {
      hash: await mustPush(deps, source),
      input: JSON.stringify({ n: 6 }),
      caller: "integration-test",
      allowed: ["memory_get"],
      onCall: (_signal: AbortSignal | undefined, call: WasmToolCall) => {
        if (call.name !== "memory_get") {
          throw new Error(`unexpected tool call ${JSON.stringify(call.name)}`);
        }
        return "bridged-ok";
      },
      check: null,
    } as unknown as WasmToolRun;
    const out = await deps.run!(undefined, run);
    expect(out).toContain("factorial: 720");
    expect(out).toContain("bridged-ok");

    // Journaled as tool_run with provenance.
    const evs = st.sessionEventsByAgent("integration-test") ?? [];
    expect(evs.some((e) => e.type === "tool_run" && JSON.stringify(e.payload).includes("tool:"))).toBe(true);

    // Listed through the operator surface.
    const list = st.toolList() ?? [];
    expect(list.length).toBe(1);
    expect(list[0]!.runs).toBe(1);
  });

  // ADR §10: a refused tool→tool call is journaled
  // (tool_event/tool_call_refused), and a timeout kills only that run's
  // runner child — later runs still work.
  integrationIt("journals a refused call and isolates a timeout", async () => {
    const [st, deps] = await integrationDeps();

    // A tool that calls shell — outside the caller's allowlist — and one
    // that sleeps.
    const refusedSrc = `package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
)

func main() {
	call, _ := json.Marshal(map[string]any{"id": 1, "call": map[string]any{"name": "shell", "args": map[string]string{"cmd": "id"}}})
	fmt.Println(string(call))
	var reply struct {
		OK    bool   \`json:"ok"\`
		Error string \`json:"error"\`
	}
	_ = json.NewDecoder(bufio.NewReader(os.Stdin)).Decode(&reply)
	fmt.Printf("reply ok=%v err=%s\\n", reply.OK, reply.Error)
}
`;
    const sleepSrc = `package main

import (
	"fmt"
	"time"
)

func main() {
	time.Sleep(30 * time.Second)
	fmt.Println("slept")
}
`;
    const hRefused = await mustPush(deps, refusedSrc);
    const hSleep = await mustPush(deps, sleepSrc);

    // 1. Refused call: run reports the refusal, journal has tool_event.
    const out = await deps.run!(undefined, {
      hash: hRefused,
      caller: "refuse-test",
      allowed: ["memory_get"],
      onCall: () => "should-not-happen",
      check: null,
    } as unknown as WasmToolRun);
    expect(out).toContain("outside the caller's grants");
    const evs = st.sessionEventsByAgent("refuse-test") ?? [];
    expect(evs.some((e) => e.type === "tool_event" && JSON.stringify(e.payload).includes("tool_call_refused"))).toBe(true);

    // 2. Timeout: a 30s module under a 3s signal fails, and a later run
    // still works.
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 3000);
    await expect(
      deps.run!(ctrl.signal, { hash: hSleep, caller: "timeout-test", allowed: [], check: null } as unknown as WasmToolRun),
    ).rejects.toThrow();
    const out2 = await deps.run!(undefined, {
      hash: hRefused,
      caller: "timeout-test",
      allowed: ["memory_get"],
      onCall: () => "x",
      check: null,
    } as unknown as WasmToolRun);
    expect(out2).toContain("reply ok=");
  });
});
