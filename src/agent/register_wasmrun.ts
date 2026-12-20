// Port of internal/agent/register_wasmrun.go.

import { Buffer } from "node:buffer";

import type * as llm from "../llm/index.js";
import { withTimeout , schema } from "../plugin/contract.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs, errMsg } from "./workspace.js";

/**
 * WasmRunToolName is the MCP front through which agents generate and run their
 * own tools as Wasm (adr/wasm-agent-tools.md §1): one uniform call path, every
 * run going through the dispatcher.
 */
export const WasmRunToolName = "wasm_run";

/**
 * WasmToolCall is one tool→tool call a running Wasm tool makes through the
 * dispatcher (adr/wasm-agent-tools.md §3, nine:runtime/tools bridged to the
 * daemon). The caller's grants are applied per call, daemon-side. Wire field
 * names are the Go json tags verbatim.
 */
export interface WasmToolCall {
  name: string;
  args: unknown;
}

/** WasmToolRun describes one execution of a stored tool module. */
export interface WasmToolRun {
  hash: string; // content hash of the module in tools:<hash>
  input: string; // JSON args passed to the tool's run
  caller: string; // agent/session id whose grants apply
  allowed: string[] | null;
  onCall: (signal: AbortSignal | undefined, call: WasmToolCall) => Promise<string> | string; // authorized dispatch
  /**
   * check reports whether a capability kind (network/fs/store/llm/journal/hitl)
   * is granted to the caller right now; null means all granted.
   */
  check?: ((kind: string) => boolean) | null;
  onJournal?: (payload: unknown) => void; // host-boundary journal hook
}

/**
 * WasmRunDeps are the seams wasm_run needs. Null compile means source→module
 * compilation is unavailable (hash-only runs still work).
 */
export interface WasmRunDeps {
  /** Compile turns Go source into a Wasm module (toolchain MCP plugin). */
  compile: ((signal: AbortSignal | undefined, source: string) => Promise<[wasm: Uint8Array, format: string]>) | null;
  /** Push stores module+source under their hash (tools:/toolsrc: namespaces). */
  push: ((signal: AbortSignal | undefined, author: string, source: string, module: Uint8Array, format: string) => Promise<string>) | null;
  /** Pull returns the verified module for a hash. */
  pull: ((signal: AbortSignal | undefined, hash: string) => Promise<[module: Uint8Array, format: string]>) | null;
  /** Run executes a stored tool in the wasm-runner, bridging tool→tool calls through OnCall, and returns the tool's output. */
  run: ((signal: AbortSignal | undefined, run: WasmToolRun) => Promise<string>) | null;
}

export const wasmRunToolDef: llm.ToolDef = {
  name: "wasm_run",
  displayName: "Wasm Run",
  description:
    "Generate and run your own tool as a Wasm module: pass Go source to compile it via the toolchain, push it to the shared tools store, and run it sandboxed in the wasm-runner — or pass the hash of a stored tool to run it. Tool→tool calls go through the dispatcher with your grants. Every run is journaled. Granted only to roles that list wasm_run.",
  input_schema: schema(
    `{"type":"object","properties":{"source":{"type":"string","description":"Go source of the tool (package main). Compiled, hashed, stored, then run."},"hash":{"type":"string","description":"sha256 hex of an already-stored tool to run."},"input":{"type":"string","description":"JSON string passed to the tool as its run input."},"timeout_seconds":{"type":"integer","description":"Wall-clock cap for compile+run (default 60)."}}}`,
  ),
};

/** shortHash renders a hash for logs/messages without panicking on short input. */
function shortHash(h: string): string {
  if (h.length <= 12) {
    return h;
  }
  return h.slice(0, 12);
}

/** WasmRunToolDef returns the wasm_run tool definition for role-gated advertisement. */
export function WasmRunToolDef(): llm.ToolDef {
  return wasmRunToolDef;
}

/**
 * RegisterWasmRun registers the wasm_run front (adr/wasm-agent-tools.md P0). A
 * null deps field means that path refuses at call time rather than running
 * unconfigured. Registration is the gate: only roles that grant wasm_run get
 * the handler.
 */
export function registerWasmRun(
  d: Dispatcher,
  deps: WasmRunDeps,
  callerOf: ((signal: AbortSignal | undefined) => Promise<[callerID: string, allowed: string[] | null]>) | null,
): void {
  d.handlers[WasmRunToolName] = async (signal, args) => {
    if (deps.push === null || deps.pull === null || deps.run === null) {
      throw new Error("wasm_run is not available: tool store or wasm-runner not configured");
    }
    const in_ = decodeArgs<{ source?: string; hash?: string; input?: string; timeout_seconds?: number }>(args);
    if (in_ === null) {
      throw new Error("bad wasm_run args: json: cannot unmarshal value into Go value of type struct");
    }
    if ((in_.source ?? "") === "" && (in_.hash ?? "") === "") {
      throw new Error("wasm_run: pass source (to compile, push and run) or hash (to run a stored tool)");
    }
    let timeoutSeconds = in_.timeout_seconds ?? 0;
    if (timeoutSeconds <= 0) {
      timeoutSeconds = 60;
    }
    const cctx = withTimeout(signal, timeoutSeconds * 1000);

    let hash = in_.hash ?? "";
    if ((in_.source ?? "") !== "") {
      if (deps.compile === null) {
        throw new Error("wasm_run: no toolchain configured, cannot compile source (add the go-toolset MCP server)");
      }
      let module: Uint8Array;
      let format: string;
      try {
        [module, format] = await deps.compile(cctx, in_.source!);
      } catch (err) {
        throw new Error(`compile: ${errMsg(err)}`, { cause: err });
      }
      let caller = "";
      if (callerOf !== null) {
        [caller] = await callerOf(cctx);
      }
      try {
        hash = await deps.push(cctx, caller, in_.source!, module, format);
      } catch (err) {
        throw new Error(`push: ${errMsg(err)}`, { cause: err });
      }
    }
    let module: Uint8Array;
    let format: string;
    try {
      [module, format] = await deps.pull(cctx, hash);
    } catch (err) {
      throw new Error(`pull tools:${shortHash(hash)}: ${errMsg(err)}`, { cause: err });
    }
    let caller = "";
    let allowed: string[] | null = null;
    if (callerOf !== null) {
      [caller, allowed] = await callerOf(cctx);
    }
    let out: string;
    try {
      out = await deps.run(cctx, {
        hash,
        input: in_.input ?? "",
        caller,
        allowed,
        onCall: async (cctx2, call) => {
          const res = await d.dispatch(cctx2, call.name, call.args);
          return res.output;
        },
      });
    } catch (err) {
      throw new Error(`wasm tool ${shortHash(hash)}: ${errMsg(err)}`, { cause: err });
    }
    void module;
    void format;
    const maxOut = 8000;
    const b = Buffer.from(out, "utf8");
    if (b.length > maxOut) {
      out = b.subarray(0, maxOut).toString("utf8") + `\n… [truncated ${b.length - maxOut} bytes]`;
    }
    return `tool ${shortHash(hash)} ran.\n${out}`;
  };
}
