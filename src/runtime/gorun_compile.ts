import { Buffer } from "node:buffer";
import type { GoCompileFn } from "../agent/register_gorun.js";
import { mcpInstanceName, type Manager, type Plugin } from "../plugin/manager.js";

// goToolsetServer is the [[mcp.server]] name of the optional Go toolset plugin
// that serves compile_go (adr/wasm-agents.md §4): source in, base64 Wasm out.
const goToolsetServer = "go-toolset";

// goCompileViaToolset builds the go_run compile seam on top of the Go toolset
// MCP plugin, so `go build` runs in the plugin's own process/container and
// never enters the Nine image.
export function goCompileViaToolset(mgr: Manager | null): GoCompileFn {
  return async (signal, source) => {
    if (mgr === null) {
      throw new Error("no plugin manager: go-toolset unavailable");
    }
    // MCP servers run as plugins named "mcp:<server>" (MCPInstanceName), so
    // the lookup must use the prefixed name.
    const p: Plugin | null = await mgr.pluginByName(mcpInstanceName(goToolsetServer));
    if (p === null) {
      throw new Error(
        `MCP server ${JSON.stringify(goToolsetServer)} is not configured or not running (add [[mcp.server]] name = ${JSON.stringify(goToolsetServer)})`,
      );
    }
    const args = { source };
    const cr = await mgr.call(signal, p, "compile_go", args);
    let out: { wasm_b64: string; format?: string };
    try {
      out = JSON.parse(cr.output);
    } catch (err) {
      throw new Error(`compile_go returned unparseable output: ${(err as Error).message}`, { cause: err });
    }
    let wasm: Uint8Array;
    try {
      wasm = new Uint8Array(Buffer.from(out.wasm_b64, "base64"));
    } catch (err) {
      throw new Error(`compile_go returned bad wasm_b64: ${(err as Error).message}`, { cause: err });
    }
    const format = out.format ?? "wasip1";
    return [wasm, format];
  };
}
