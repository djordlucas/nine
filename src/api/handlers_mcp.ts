// Ported from internal/api/handlers_mcp.go.
//
// The MCP export endpoint (adr/modular_nine.md §6, P6): /api/v1/mcp serves the
// daemon's tool roster as MCP streamable HTTP — tools/list synced from the
// daemon, tools/call proxied to plugin_call. OpenAPI cannot describe the MCP
// protocol, so like the WebSocket route this one is mounted by hand, outside
// the document; it sits under /api/ so the auth middleware chain covers it
// exactly like every other API path. server.ts mounts it at mcpPath and calls
// this.mcpHandler().
import { Buffer } from "node:buffer";

import * as protocol from "../protocol/index.js";
import { MCPServer } from "../mcp/server.js";
import { syncExportTools, type ExportClient, type ExportTool } from "../mcp/export.js";
import { Server, httpError, writeJSONResponse, type Handler, type Request, type ResponseWriter } from "./server.js";
import { patchClass } from "../util/patch.js";

// mcpPath is the route server.ts mounts the export handler on ("/api/v1/mcp").
export const mcpPath = "/api/v1/mcp";

declare module "./server.js" {
  interface Server {
    mcpHandler(): Handler;
  }
}

// apiExportClient dials the daemon per operation, the way every handler here
// does, and adapts the wire client to mcp.ExportClient.
class apiExportClient implements ExportClient {
  constructor(private s: Server) {}

  async listTools(): Promise<ExportTool[]> {
    const cl = await this.s.getDaemonClient();
    try {
      const tools = await cl.listTools();
      return tools.map((t: protocol.ToolSummary) => ({
        plugin: t.plugin,
        name: t.name,
        description: t.description,
        input_schema: t.input_schema,
      }));
    } finally {
      cl.close(); //nolint:errcheck
    }
  }

  async callTool(tool: string, args: unknown, liveState: boolean): Promise<string> {
    const cl = await this.s.getDaemonClient();
    try {
      return await cl.callTool(tool, args, liveState);
    } finally {
      cl.close(); //nolint:errcheck
    }
  }
}

// mcpHandler returns the streamable-HTTP handler for the export server. The
// underlying MCP server is built once (Server.mcpOnce/mcpSrv), without
// touching the daemon: the roster is synced on the first request and then on a
// ticker, so neither route registration nor an API boot with the daemon down
// makes a socket call, and a failed sync leaves the last roster in place.
patchClass(() => Server, "mcpHandler", function (this: Server,): Handler {
  this.mcpOnce.do(() => {
    const srv = new MCPServer("nine", this.version); // WithToolCapabilities(false) is MCPServer's default
    this.mcpSrv = srv;
    const t = setInterval(() => {
      // Go: for range time.NewTicker(10s).C { _ = mcp.SyncExportTools(...) }
      void syncExportTools(srv, new apiExportClient(this)).catch(() => {});
    }, 10_000);
    if (typeof t.unref === "function") t.unref();
  });
  const srv = this.mcpSrv as MCPServer;
  const sh = streamableHTTPHandler(srv);
  // Go: var synced sync.Once — sync.Once.Do *blocks* until the first sync
  // completes, so the first request always sees the roster. A fire-and-forget
  // here would serve it empty instead.
  let syncP: Promise<void> | null = null;
  const self = this;
  return async (w, r) => {
    // Start reading the request body before yielding: an HTTP body that sits
    // unread while the first-request roster sync runs can be lost, and the
    // cached text is what the JSON-RPC parse below reads.
    const bodyP = r.readBody().catch(() => "");
    if (syncP === null) {
      syncP = syncExportTools(srv, new apiExportClient(self)).catch(() => {});
    }
    await syncP;
    await bodyP;
    await sh(w, r);
  };
});

// --- stateless MCP streamable HTTP (mcp-go's StreamableHTTPServer with
// WithStateLess(true)), mirroring the handler in src/mcp/server.ts, which is
// not exported because the plugin path serves over a socket instead. ---

// Protocol versions known to the vendored SDK, newest first (copy of
// src/mcp/server.ts's list, kept in sync there).
const validProtocolVersions = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const defaultMaxRequestBodyBytes = 4 << 20;
const PARSE_ERROR = -32700;

// streamableHTTPHandler serves srv as MCP streamable HTTP in stateless mode:
// no session is minted or echoed, POST answers with a single application/json
// body (202 for notifications and client responses), GET holds a standalone
// SSE listening stream open, DELETE terminates nothing and answers 200.
function streamableHTTPHandler(srv: MCPServer): (w: ResponseWriter, r: Request) => Promise<void> {
  return async (w, r) => {
    const versionHeaderValue = r.header.get("mcp-protocol-version");
    const rejectVersion = (isInitialize: boolean): boolean => {
      // The header is only required after initialize; "" is allowed.
      if (!isInitialize && versionHeaderValue !== "" && !validProtocolVersions.includes(versionHeaderValue)) {
        httpError(w, `Unsupported protocol version: ${versionHeaderValue}`, 400);
        return true;
      }
      return false;
    };

    switch (r.method) {
      case "POST": {
        const contentType = r.header.get("content-type").split(";")[0]!.trim().toLowerCase();
        if (contentType !== "application/json") {
          httpError(w, "Invalid content type: must be 'application/json'", 400);
          return;
        }
        const raw = await r.readBody();
        if (Buffer.byteLength(raw) > defaultMaxRequestBodyBytes) {
          // Go caps the body at 4 MiB while reading (io.LimitReader); the
          // check after the read answers the same 413.
          httpError(w, `request body exceeds ${defaultMaxRequestBodyBytes} bytes`, 413);
          return;
        }
        let msg: unknown;
        try {
          msg = JSON.parse(raw);
        } catch {
          writeJSONResponse(w, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: PARSE_ERROR, message: "request body is not valid json" },
          });
          return;
        }
        const m = msg !== null && typeof msg === "object" && !Array.isArray(msg) ? (msg as Record<string, unknown>) : {};
        const method = typeof m.method === "string" ? m.method : "";
        if (rejectVersion(method === "initialize")) return;

        const hasID = m.id !== undefined && m.id !== null;
        // A client-to-server response (no method, id + result/error) is
        // acknowledged with 202 and no body, per the streamable-HTTP rules.
        if (method === "" && hasID) {
          w.writeHeader(202);
          w.end();
          return;
        }

        // The request's context ends when the client disconnects.
        const ac = new AbortController();
        r.raw?.once("close", () => {
          if (!ac.signal.aborted) ac.abort(new Error("context canceled"));
        });

        const respMsg = await srv.handleMessage(ac.signal, raw);
        if (respMsg === null) {
          // A notification: 202 Accepted, no body. In stateless mode no
          // Mcp-Session-Id is ever minted, so none is echoed on initialize.
          w.writeHeader(202);
          w.end();
          return;
        }
        writeJSONResponse(w, 200, respMsg); // json.Encoder.Encode appends a newline
        return;
      }
      case "GET": {
        if (rejectVersion(false)) return;
        // Stateless server: a standalone SSE listening stream, held open until
        // the client goes away (no notifications are ever broadcast here).
        w.header.set("Content-Type", "text/event-stream");
        w.header.set("Connection", "keep-alive");
        w.header.set("Cache-Control", "no-cache");
        w.writeHeader(200);
        await new Promise<void>((resolve) => {
          r.raw?.once("close", resolve);
          w.raw?.once("close", resolve);
        });
        return;
      }
      case "DELETE": {
        if (rejectVersion(false)) return;
        // StatelessSessionIdManager.Terminate is a no-op, so DELETE answers 200.
        w.writeHeader(200);
        w.end();
        return;
      }
      case "HEAD": {
        w.writeHeader(200);
        w.end();
        return;
      }
      default:
        httpError(w, "404 page not found", 404);
        return;
    }
  };
}
