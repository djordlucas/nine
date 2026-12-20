// Port of internal/cli/mcp.go.
import { type Readable, type Writable } from "node:stream";

import { type Config } from "../config/index.js";
import { exportServer, syncExportTools, type ExportClient, type ExportTool } from "../mcp/export.js";
import { serveStdio } from "../mcp/server.js";
import { type Client } from "../protocol/index.js";
import { CLI } from "./commands.js";
import { asError } from "./index.js";
import { patchClass } from "../util/patch.js";

declare module "./commands.js" {
  interface CLI {
    mcpExport(cfg: Config): Promise<Error | null>;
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
