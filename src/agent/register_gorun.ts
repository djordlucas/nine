// Port of internal/agent/register_gorun.go.

import { Buffer } from "node:buffer";

import type * as llm from "../llm/index.js";
import { withTimeout , schema } from "../plugin/contract.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs, errMsg } from "./workspace.js";

/**
 * GoCompileFn compiles Go source to a Wasm module. In production it is served
 * by the optional Go toolset MCP plugin (`[[mcp.server]]` name "go-toolset",
 * tool compile_go), so the toolchain never enters the Nine image
 * (adr/wasm-agents.md §4, P4). format is "wasip1" or "wasip2".
 */
export type GoCompileFn = (
  signal: AbortSignal | undefined,
  source: string,
) => Promise<[wasm: Uint8Array, format: string]>;

/**
 * GoRunFn executes a Wasm module in the wasm-runner (never the daemon process)
 * with no filesystem or network capabilities, returning its stdout.
 */
export type GoRunFn = (signal: AbortSignal | undefined, wasm: Uint8Array, format: string) => Promise<string> | string;

/** GoRunToolName is the gated sandboxed code-execution tool (adr/wasm-agents.md §4). */
export const GoRunToolName = "go_run";

export const goRunToolDef: llm.ToolDef = {
  name: "go_run",
  displayName: "Go Run",
  description:
    "Write Go code, compile it to Wasm via the go-toolset, and run it sandboxed in the wasm-runner (no filesystem or network). Returns the program's stdout. Granted only to roles that list go_run.",
  input_schema: schema(
    `{"type":"object","required":["source"],"properties":{"source":{"type":"string","description":"Complete Go program (package main, func main) to compile and run"},"timeout_seconds":{"type":"integer","description":"Wall-clock cap for compile+run (default 60)"}}}`,
  ),
};

/**
 * RegisterGoRun registers the gated go_run tool (adr/wasm-agents.md §4). A null
 * compile or run seam means the deployment has no toolset/runner, and the tool
 * refuses at call time rather than being advertised broken. Registration is the
 * gate: the runtime only calls this for roles that grant "go_run".
 */
export function registerGoRun(d: Dispatcher, compile: GoCompileFn | null, run: GoRunFn | null): void {
  d.handlers["go_run"] = async (signal, args) => {
    if (compile === null || run === null) {
      throw new Error("go_run is not available: no Go toolset or wasm-runner configured");
    }
    const in_ = decodeArgs<{ source: string; timeout_seconds?: number }>(args);
    if (in_ === null) {
      throw new Error("bad go_run args: json: cannot unmarshal value into Go value of type struct");
    }
    if ((in_.source ?? "") === "") {
      throw new Error("go_run: source is required");
    }
    let timeoutSeconds = in_.timeout_seconds ?? 0;
    if (timeoutSeconds <= 0) {
      timeoutSeconds = 60;
    }
    const cctx = withTimeout(signal, timeoutSeconds * 1000);

    let wasm: Uint8Array;
    let format: string;
    try {
      [wasm, format] = await compile(cctx, in_.source!);
    } catch (err) {
      throw new Error(`compile_go: ${errMsg(err)}`, { cause: err });
    }
    let out: string;
    try {
      out = await run(cctx, wasm, format);
    } catch (err) {
      throw new Error(`wasm run: ${errMsg(err)}`, { cause: err });
    }
    const maxOut = 8000;
    // Go slices bytes: out[:maxOut].
    const b = Buffer.from(out, "utf8");
    if (b.length > maxOut) {
      out = b.subarray(0, maxOut).toString("utf8") + `\n… [truncated ${b.length - maxOut} bytes]`;
    }
    return out;
  };
}

/** GoRunToolDef returns the go_run tool definition for role-gated advertisement. */
export function GoRunToolDef(): llm.ToolDef {
  return goRunToolDef;
}
