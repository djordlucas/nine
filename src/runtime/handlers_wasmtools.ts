import * as protocol from "../protocol/index.js";
import { Store as MemoryStore } from "../memory/db.js";
import type { WasmToolRun } from "../agent/register_wasmrun.js";
import { wasmRunDeps, journalToolRun } from "./wasm_tools.js";
import { Daemon, type MsgEncoder } from "./daemon.js";

// Operator surface for agent-generated Wasm tools (adr/wasm-agent-tools.md §6):
// one wasm_tools verb with ops list|get|source|run|revoke over the
// hash-addressed tools:/toolsrc:/toolmeta: store. run is a sandboxed test
// invocation in a per-call wasm-runner child whose tool→tool calls go through
// the core dispatcher pruned to a safe read-only set.

// wasmToolSandbox is the allowlist for the operator's "Run test" path: read-only
// core tools only, no llm/journal/hitl/network kinds.
export const wasmToolSandbox = [
  "read_file", "list_files", "tool_list", "doc_read", "doc_search", "memory_get", "gap_report",
];

// toolStore resolves the concrete memory Store behind the daemon's query
// backend (per-agent router or direct), null when there is none.
export function toolStore(d: Daemon): MemoryStore | null {
  if (d.store instanceof MemoryStore) {
    return d.store;
  }
  return d.registry;
}

export async function handleWasmTools(d: Daemon, signal: AbortSignal | undefined, enc: MsgEncoder, r: protocol.WasmToolsReq): Promise<void> {
  const reply = (v: unknown) => {
    let b: string;
    try {
      b = JSON.stringify(v);
    } catch (err) {
      enc.encode(protocol.newErrorMsg((err as Error).message));
      return;
    }
    enc.encode(protocol.newTextMsg(protocol.TypeWasmTools, b));
  };
  const fail = (err: unknown) => {
    enc.encode(protocol.newErrorMsg(err instanceof Error ? err.message : String(err)));
  };
  const store = toolStore(d);
  if (store === null) {
    fail(new Error("no tool store configured"));
    return;
  }
  switch (r.op) {
    case "list": {
      try {
        const list = store.toolList();
        reply({ tools: list });
      } catch (err) {
        fail(err);
      }
      break;
    }
    case "get": {
      try {
        const [meta, ok] = store.toolMetaGet(r.hash);
        if (!ok) {
          fail(new Error(`no tool tools:${r.hash}`));
          return;
        }
        reply(meta);
      } catch (err) {
        fail(err);
      }
      break;
    }
    case "source": {
      try {
        const src = store.toolSource(r.hash);
        reply({ hash: r.hash, source: src });
      } catch (err) {
        fail(err);
      }
      break;
    }
    case "revoke": {
      try {
        store.toolRevoke(r.hash);
        journalToolRun(store)("operator", "tool_revoke", { hash: r.hash });
        reply({ hash: r.hash, revoked: true });
      } catch (err) {
        fail(err);
      }
      break;
    }
    case "run": {
      try {
        const out = await runStoredToolSandboxed(d, signal, store, r.hash, r.input);
        // The model-facing path spills over-cap output via the dispatcher
        // (adr/tool-output-spill.md); the operator JSON reply is capped inline
        // so one chatty tool cannot balloon the response.
        const maxRunReply = 64 * 1024;
        let truncated = false;
        let capped = out;
        if (capped.length > maxRunReply) {
          capped = capped.slice(0, maxRunReply);
          truncated = true;
        }
        reply({ hash: r.hash, output: capped, truncated });
      } catch (err) {
        fail(err);
      }
      break;
    }
    default:
      fail(new Error(`unknown wasm_tools op ${JSON.stringify(r.op)}`));
  }
}

// runStoredToolSandboxed runs a stored tool once for the operator's "Run test"
// (adr/wasm-agent-tools.md §6): a per-call runner child, tool→tool calls through
// the core dispatcher, allowlisted to the read-only sandbox set and gated by the
// live capability grants, journaled as tool_run.
export async function runStoredToolSandboxed(
  d: Daemon,
  signal: AbortSignal | undefined,
  store: MemoryStore,
  hash: string,
  input: string,
): Promise<string> {
  if (d.core === null) {
    throw new Error("no core dispatcher bound for tool calls");
  }
  const deps = wasmRunDeps(store, d.grants, null, d.wasmToolMaxMemoryMB, journalToolRun(store));
  const allowed = [...wasmToolSandbox];
  const run: WasmToolRun = {
    hash,
    input,
    caller: "operator",
    allowed,
    onCall: async (c2, call) => {
      if (!d.core!.has(call.name)) {
        throw new Error(`tool ${JSON.stringify(call.name)} is outside the sandbox set`);
      }
      const res = await d.core!.dispatch(c2, call.name, call.args);
      return res.output;
    },
  };
  if (deps.run === null) {
    throw new Error("wasm runner unavailable");
  }
  return deps.run(signal, run);
}
