import { MCPServer, type ServerToolEntry } from "./server.js";

// The export direction (adr/modular_nine.md §6, P6): Nine as an MCP server for
// external clients — `nine mcp export` over stdio, and the API server's /mcp
// endpoint — adapting the daemon's list_tools/plugin_call (R-PROTO.5). One
// adapter serves both: tools/list is answered from a registry synced from the
// daemon, tools/call proxies each call back to it. Sampling and elicitation
// are never advertised, so they are refused; the exported surface sits
// behind the API's authentication like every other API path.

// ExportTool is one daemon tool as the export proxy sees it — the shape of
// protocol.ToolSummary, kept local so this package does not depend on the
// wire package.
export interface ExportTool {
  plugin: string;
  name: string;
  description: string;
  input_schema?: unknown;
}

// ExportClient is the daemon surface the export proxies: the roster read and
// the direct tool call (R-PROTO.5).
export interface ExportClient {
  listTools(): Promise<ExportTool[]>;
  callTool(tool: string, args: unknown, liveState: boolean): Promise<string>;
}

// exportServer builds an MCP server whose tools are the daemon's current
// roster, each call proxied to cl.callTool. Sampling and elicitation are not
// advertised, so they are refused.
export async function exportServer(name: string, version: string, cl: ExportClient): Promise<MCPServer> {
  const srv = new MCPServer(name, version);
  await syncExportTools(srv, cl);
  return srv;
}

// syncExportTools replaces the server's tool registry with the daemon's
// current roster. Call it again after a plugins reload to export the new set;
// until then the export serves the roster as of the last sync.
export async function syncExportTools(srv: MCPServer, cl: ExportClient): Promise<void> {
  let tools: ExportTool[];
  try {
    tools = await cl.listTools();
  } catch (err) {
    throw new Error(`list tools: ${(err as Error).message}`);
  }
  const out: ServerToolEntry[] = tools.map((t) => {
    const name = t.name;
    return {
      tool: { name: t.name, description: t.description, inputSchema: t.input_schema },
      handler: async (_signal, req) => {
        let res: string;
        try {
          res = await cl.callTool(name, req.getArguments(), false);
        } catch (err) {
          // In-band isError, the same failure shape the in-proc path gives
          // the model, so an exported call fails like a dispatched one.
          // (mcp-go's NewToolResultErrorFromErr appends the error to the text.)
          const msg = (err as Error).message;
          return { content: [{ type: "text", text: `${msg}: ${msg}` }], isError: true };
        }
        return { content: [{ type: "text", text: res }] };
      },
    };
  });
  srv.setTools(out);
}
