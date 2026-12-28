// Port of internal/cli/mcp.go.
import { type Readable, type Writable } from "node:stream";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { type Config } from "../config/index.js";
import { exportServer, syncExportTools, type ExportClient, type ExportTool } from "../mcp/export.js";
import { MCPServer, serveStdio, type CallToolRequest, type CallToolResult } from "../mcp/server.js";
import { loopCompiler } from "../toolchain/javy.js";
import { type Client } from "../protocol/index.js";
import { CLI } from "./commands.js";
import { asError } from "./index.js";
import { patchClass } from "../util/patch.js";

declare module "./commands.js" {
  interface CLI {
    mcpExport(cfg: Config): Promise<Error | null>;
    mcpJavy(): Promise<Error | null>;
  }
}

// `nine mcp export` — the export direction of adr/modular_nine.md §6 (P6):
// Nine as an MCP server over stdio, so an external MCP client can use the
// daemon's tools. tools/list is the daemon's roster (resynced on a ticker, so
// a plugins reload is picked up), tools/call proxies plugin_call. Sampling and
// elicitation are refused by the server (the capability is never advertised).

// mcpExportClient adapts the wire client to the mcp ExportClient interface.
class MCPExportClient implements ExportClient {
  constructor(private cl: Client) {}

  async listTools(): Promise<ExportTool[]> {
    const tools = await this.cl.listTools();
    return tools.map((t) => ({
      plugin: t.plugin,
      name: t.name,
      description: t.description,
      input_schema: t.input_schema,
    }));
  }

  async callTool(tool: string, args: unknown, liveState: boolean): Promise<string> {
    return this.cl.callTool(tool, args, liveState);
  }
}

// MCPExport serves the daemon's tool roster as an MCP stdio server.
patchClass(() => CLI, "mcpExport", async function (this: CLI, cfg: Config): Promise<Error | null> {
  // CLI.connect (commands.go) — starts the daemon if none is up. It returns
  // the connection or an Error, not a throw.
  const conn = await this.connect(cfg);
  if (conn instanceof Error) return conn;
  const cl = conn;
  try {
    const ec = new MCPExportClient(cl);
    let srv;
    try {
      srv = await exportServer("nine", this.version, ec);
    } catch (e) {
      return asError(e);
    }

    // signal.NotifyContext(context.Background(), SIGTERM, SIGINT)
    const ac = new AbortController();
    const onSig = () => {
      if (!ac.signal.aborted) ac.abort();
    };
    process.once("SIGTERM", onSig);
    process.once("SIGINT", onSig);
    try {
      // Keep the exported roster in step with the daemon: a `nine plugins reload`
      // after the export started shows up on the next sync.
      void (async () => {
        for (;;) {
          await new Promise((r) => setTimeout(r, 5000)); // time.NewTicker(5 * time.Second)
          if (ac.signal.aborted) return;
          try {
            await syncExportTools(srv, ec);
          } catch {
            // A daemon restart mid-export leaves the last roster in
            // place; the next successful sync replaces it.
            continue;
          }
        }
      })();

      try {
        await serveStdio(ac.signal, this.in as unknown as Readable, this.out as unknown as Writable, srv);
        return null;
      } catch (e) {
        return asError(e); // Go: return mcp.ServeStdio(…)
      }
    } finally {
      process.removeListener("SIGTERM", onSig); // defer stop()
      process.removeListener("SIGINT", onSig);
    }
  } finally {
    cl.close(); // defer cl.Close() //nolint:errcheck
  }
});

// `nine mcp javy` — the loop toolchain as an MCP stdio server
// (adr/agent-db-consolidation.md §2): §5's one form for shared tooling, so
// any MCP client — the daemon's own [[mcp.server]] wiring included — compiles
// loop JS into a wasm blob through the same daemon-side toolchain the write
// verbs use. Never client-side code execution, never an agent-run compiler:
// the source arrives, the blob leaves, the compile happens here.
class MCPJavyClient implements ExportClient {
  async listTools(): Promise<ExportTool[]> {
    return [
      {
        plugin: "javy",
        name: "loop_compile",
        description:
          "Compile a loop's JavaScript source into a wasm blob with the Javy toolchain. Returns the module base64, its sha256 content address and the host ABI it targets; adopt it with the daemon's loop verbs.",
        input_schema: {
          type: "object",
          required: ["source"],
          properties: {
            source: { type: "string", description: "The loop's JavaScript source, against the host-interface SDK (see loop_sdk)." },
          },
        },
      },
      {
        plugin: "javy",
        name: "loop_sdk",
        description:
          "The shipped stock loop source: the host-interface SDK and the stock policy in one file — the templated starting point for a custom loop.",
        input_schema: { type: "object", properties: {} },
      },
    ];
  }

  async callTool(tool: string, args: unknown, _liveState: boolean): Promise<string> {
    if (tool === "loop_sdk") {
      return JSON.stringify({ source: stockLoopSource() });
    }
    if (tool === "loop_compile") {
      const source = (args as { source?: string } | null)?.source ?? "";
      if (source === "") {
        throw new Error("loop_compile requires source");
      }
      const { bytes, toolchain } = await loopCompiler(source);
      return JSON.stringify({
        wasm_base64: Buffer.from(bytes).toString("base64"),
        sha256: createHash("sha256").update(bytes).digest("hex"),
        host_abi: 1,
        toolchain,
      });
    }
    throw new Error(`unknown javy tool ${JSON.stringify(tool)}`);
  }
}

// stockLoopSource reads the shipped stock loop source — the SDK and the stock
// policy — from loops/ beside the repo root.
export function stockLoopSource(): string {
  const p = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../loops/stock-loop.js");
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

// mcpJavy serves the loop toolchain over stdio until the signal aborts.
patchClass(() => CLI, "mcpJavy", async function (this: CLI): Promise<Error | null> {
  const srv = new MCPServer("javy", this.version);
  const jc = new MCPJavyClient();
  const text = (body: string): CallToolResult => ({ content: [{ type: "text", text: body }] });
  for (const t of await jc.listTools()) {
    srv.addTool(
      { name: t.name, description: t.description, inputSchema: t.input_schema },
      async (_signal: AbortSignal | undefined, req: CallToolRequest): Promise<CallToolResult> => {
        try {
          return text(await jc.callTool(t.name, req.getArguments(), false));
        } catch (err) {
          return { content: [{ type: "text", text: (err as Error).message }], isError: true };
        }
      },
    );
  }
  const ac = new AbortController();
  const onSig = () => {
    if (!ac.signal.aborted) ac.abort();
  };
  process.once("SIGTERM", onSig);
  process.once("SIGINT", onSig);
  try {
    await serveStdio(ac.signal, this.in as unknown as Readable, this.out as unknown as Writable, srv);
    return null;
  } catch (e) {
    return asError(e);
  } finally {
    process.removeListener("SIGTERM", onSig);
    process.removeListener("SIGINT", onSig);
  }
});
