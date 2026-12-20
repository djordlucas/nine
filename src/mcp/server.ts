import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Readable, Writable } from "node:stream";
import { goMarshal, ctxErrText } from "./mcp.js";
import type { Content } from "./content.js";
import { LineScanner } from "./stdio.js";

// The server side: serving Nine's own tools over MCP (adr/modular_nine.md §9.5).
// It exists for tools that cross a process boundary — `nine mcp serve shell`
// today — so that MCP is the only wire protocol across one. Built-in tools that
// stay in-process never come here.
//
// The Go build used the vendored mark3labs/mcp-go SDK; this port carries the
// subset of its wire behavior that Nine exercises (initialize, ping,
// tools/list, tools/call, method-not-found refusals, and the stateless
// streamable-HTTP + stdio transports) directly on node:http, so no extra npm
// package is needed.

export const TransportEnv = "NINE_MCP_TRANSPORT"; // "stdio", or empty for the default streamable HTTP on SocketEnv
export const TransportStdio = "stdio"; // the stdio transport opt-in
export const SocketEnv = "NINE_PLUGIN_SOCKET"; // per-instance Unix socket the plugin manager allocated

// JSON-RPC 2.0 error codes, as mcp-go's mcp package defines them.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

// Protocol versions known to the vendored SDK, newest first; the newest is
// "modern" (handshake removed) and can never be negotiated through initialize.
const validProtocolVersions = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const latestLegacyProtocolVersion = "2025-11-25";

function isValidProtocolVersion(v: string): boolean {
  return validProtocolVersions.includes(v);
}

function isModernProtocol(v: string): boolean {
  // A valid ISO date at or after 2026-07-28.
  return /^\d{4}-\d{2}-\d{2}$/.test(v) && v >= "2026-07-28";
}

// negotiateLegacyVersion is mcp-go's NegotiateLegacyVersion: echo the client's
// version when it is a known legacy one, else cap at the latest legacy version.
function negotiateLegacyVersion(clientVersion: string): string {
  // For backwards compatibility, if the server does not receive a version, it
  // SHOULD assume 2025-03-26.
  if (clientVersion === "") clientVersion = "2025-03-26";
  if (isValidProtocolVersion(clientVersion) && !isModernProtocol(clientVersion)) {
    return clientVersion;
  }
  return latestLegacyProtocolVersion;
}

/** A JSON-RPC 2.0 response or error, as mcp-go's JSONRPCMessage marshals. */
export type JSONRPCMessage =
  | { jsonrpc: "2.0"; id: string | number; result: unknown }
  | { jsonrpc: "2.0"; id: string | number | null; error: { code: number; message: string } };

function response(id: string | number, result: unknown): JSONRPCMessage {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(id: string | number | null, code: number, message: string): JSONRPCMessage {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** CallToolRequest is mcp-go's CallToolRequest, reduced to what handlers use. */
export class CallToolRequest {
  readonly params: { name: string; arguments?: unknown };

  constructor(params: { name: string; arguments?: unknown }) {
    this.params = params;
  }

  // getArguments returns the arguments as a map, or null when they are not a
  // JSON object (mcp-go's GetArguments).
  getArguments(): Record<string, unknown> | null {
    const a = this.params.arguments;
    return a !== null && typeof a === "object" && !Array.isArray(a) ? (a as Record<string, unknown>) : null;
  }
}

/** CallToolResult is mcp-go's CallToolResult for text content. */
export interface CallToolResult {
  content: Content[];
  isError?: boolean;
}

export type ServerToolHandler = (
  signal: AbortSignal | undefined,
  req: CallToolRequest,
) => Promise<CallToolResult>;

/** ServerTool is mcp-go's server.ServerTool: a tool plus its handler. */
export interface ServerToolEntry {
  tool: { name: string; description?: string; inputSchema?: unknown };
  handler: ServerToolHandler;
}

// MCPServer is the subset of mcp-go's server.MCPServer that Nine uses, with the
// same wire behavior: tools are advertised with an empty tools capability
// (WithToolCapabilities(false)), listed sorted by name, and called through
// their handler. Sampling and elicitation are never advertised, so requests
// for them are refused with method-not-found.
export class MCPServer {
  private name: string;
  private version: string;
  private tools = new Map<string, ServerToolEntry>();

  constructor(name: string, version: string) {
    this.name = name;
    this.version = version;
  }

  addTool(tool: { name: string; description?: string; inputSchema?: unknown }, handler: ServerToolHandler): void {
    this.tools.set(tool.name, { tool, handler });
  }

  /** setTools replaces the tool registry wholesale (a resync after a reload). */
  setTools(entries: ServerToolEntry[]): void {
    this.tools = new Map(entries.map((e) => [e.tool.name, e]));
  }

  listTools(): Map<string, ServerToolEntry> {
    return this.tools;
  }

  // handleMessage processes one incoming JSON-RPC message and returns the
  // response to write, or null for notifications and client responses.
  async handleMessage(signal: AbortSignal | undefined, raw: string): Promise<JSONRPCMessage | null> {
    let msg: unknown = null;
    let parseFailed = false;
    try {
      msg = JSON.parse(raw);
    } catch {
      parseFailed = true;
    }
    if (parseFailed || (msg !== null && (typeof msg !== "object" || Array.isArray(msg)))) {
      return errorResponse(null, PARSE_ERROR, "Failed to parse message");
    }
    const m = (msg ?? {}) as Record<string, unknown>;

    // A JSON-RPC 2.0 request id is a string or a number; a boolean, object or
    // array id cannot be echoed in a response, so it is rejected up front.
    let id: string | number | null = null;
    const rawID = m.id;
    if (rawID !== undefined && rawID !== null) {
      if (typeof rawID === "boolean" || typeof rawID === "object") {
        return errorResponse(null, INVALID_REQUEST, "Invalid request id");
      }
      id = rawID as string | number;
    }

    if (m.jsonrpc !== "2.0") {
      return errorResponse(id, INVALID_REQUEST, "Invalid JSON-RPC version");
    }

    if (id === null) {
      // A notification: handled (cancelled is the only one with an effect) and
      // never answered.
      return null;
    }

    const method = typeof m.method === "string" ? m.method : "";
    const hasResultKey = "result" in m;
    // A message without a method but with a result/error is a response to a
    // request the server sent (e.g. a ping keep-alive); it is not answered.
    if (hasResultKey && m.result !== null) return null;
    if (method === "" && (hasResultKey || (m.error !== undefined && m.error !== null))) return null;

    switch (method) {
      case "initialize": {
        const params = (m.params ?? {}) as Record<string, unknown>;
        const clientVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return response(id, {
          protocolVersion: negotiateLegacyVersion(clientVersion),
          capabilities: { tools: {} }, // WithToolCapabilities(false): listChanged omitted
          serverInfo: { name: this.name, version: this.version },
        });
      }
      case "ping":
        return response(id, {});
      case "tools/list": {
        // Tool names are sorted for consistent ordering (mcp-go's filteredTools).
        const names = [...this.tools.keys()].sort();
        return response(id, { tools: names.map((n) => toolToJSON(this.tools.get(n)!.tool)) });
      }
      case "tools/call": {
        const params = (m.params ?? {}) as Record<string, unknown>;
        const name = typeof params.name === "string" ? params.name : "";
        const entry = this.tools.get(name);
        if (!entry) {
          return errorResponse(id, INVALID_PARAMS, `tool '${name}' not found: tool not found`);
        }
        const req = new CallToolRequest({ name, arguments: params.arguments });
        let result: CallToolResult;
        try {
          result = await entry.handler(signal, req);
        } catch (err) {
          return errorResponse(id, INTERNAL_ERROR, (err as Error).message);
        }
        const out: Record<string, unknown> = { content: result.content };
        if (result.isError) out.isError = true;
        return response(id, out);
      }
      default:
        // Sampling, elicitation, and anything else: the capability is never
        // advertised, so the request is refused as an unknown method.
        return errorResponse(id, METHOD_NOT_FOUND, `Method ${method} not found`);
    }
  }
}

// toolToJSON is mcp-go's Tool.MarshalJSON for a tool built with a raw schema.
function toolToJSON(t: { name: string; description?: string; inputSchema?: unknown }): Record<string, unknown> {
  const m: Record<string, unknown> = { name: t.name };
  if (t.description) m.description = t.description;
  // A tool built with a nil raw schema still carries the zero ToolInputSchema,
  // which mcp-go marshals as {"type":"","properties":{},"required":[]}.
  m.inputSchema =
    t.inputSchema !== undefined && t.inputSchema !== null ? t.inputSchema : { type: "", properties: {}, required: [] };
  return m;
}

// ServerTool is one tool to serve, in the same shape the plugin contract uses:
// the input schema is a raw JSON schema, carried through unchanged (MCP spells
// the field inputSchema; only the envelope key differs).
export interface ServerTool {
  name: string;
  description: string;
  inputSchema?: unknown;
}

// Handler is one tool's implementation, in the plugin contract's shape: raw
// JSON arguments in, one string out.
export type Handler = (signal: AbortSignal | undefined, args: unknown) => string | Promise<string>;

// newServer builds the MCP server advertising tools, each wired to its handler.
// A handler error becomes an in-band isError result, which the client maps back
// to an error — the same failure the model sees from the legacy envelope.
export function newServer(
  name: string,
  version: string,
  tools: ServerTool[],
  handlers: Map<string, Handler>,
): MCPServer {
  const srv = new MCPServer(name, version);
  for (const t of tools) {
    const h = handlers.get(t.name);
    if (!h) {
      continue;
    }
    srv.addTool({ name: t.name, description: t.description, inputSchema: t.inputSchema }, async (signal, req) => {
      let out: string;
      try {
        out = await h(signal, req.getArguments());
      } catch (err) {
        // mcp-go's NewToolResultErrorFromErr(err.Error(), err) appends the
        // error to the text: "msg: msg".
        const msg = (err as Error).message;
        return { content: [{ type: "text", text: `${msg}: ${msg}` }], isError: true };
      }
      return { content: [{ type: "text", text: out }] };
    });
  }
  return srv;
}

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

// DefaultMaxRequestBodyBytes is mcp-go's default bound on a POST body.
const defaultMaxRequestBodyBytes = 4 << 20;

function writeHTTPError(res: ServerResponse, msg: string, code: number): void {
  // Modeled after net/http's http.Error.
  res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
  res.end(msg + "\n");
}

function writeJSONRPCErrorStatus(
  res: ServerResponse,
  status: number,
  id: string | number | null,
  code: number,
  message: string,
): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(goMarshal(errorResponse(id, code, message)) + "\n");
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const chunk of req) {
    const c = chunk as Buffer;
    chunks.push(c);
    n += c.length;
    if (n > limit) {
      const err = new Error("body too large") as Error & { tooLarge: boolean };
      err.tooLarge = true;
      throw err;
    }
  }
  return Buffer.concat(chunks);
}

// streamableHTTPHandler is mcp-go's StreamableHTTPServer in stateless mode
// (WithStateLess(true)): no session is minted or echoed, POST answers with a
// single application/json body (202 for notifications and client responses),
// GET holds a standalone SSE listening stream open, DELETE terminates nothing
// and answers 200.
function streamableHTTPHandler(srv: MCPServer): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const versionHeaderValue = firstHeaderValue(req.headers["mcp-protocol-version"]);
    const rejectVersion = (isInitialize: boolean): boolean => {
      // The header is only required after initialize; "" is allowed.
      if (!isInitialize && versionHeaderValue !== "" && !isValidProtocolVersion(versionHeaderValue)) {
        writeHTTPError(res, `Unsupported protocol version: ${versionHeaderValue}`, 400);
        return true;
      }
      return false;
    };

    switch (req.method) {
      case "POST": {
        const contentType = (firstHeaderValue(req.headers["content-type"]) ?? "").split(";")[0]!.trim().toLowerCase();
        if (contentType !== "application/json") {
          writeHTTPError(res, "Invalid content type: must be 'application/json'", 400);
          return;
        }
        let body: Buffer;
        try {
          body = await readBody(req, defaultMaxRequestBodyBytes);
        } catch (err) {
          if ((err as { tooLarge?: boolean }).tooLarge) {
            writeJSONRPCErrorStatus(
              res,
              413,
              null,
              INVALID_REQUEST,
              `request body exceeds ${defaultMaxRequestBodyBytes} bytes`,
            );
          } else {
            writeJSONRPCErrorStatus(res, 400, null, PARSE_ERROR, "request body is not valid json");
          }
          return;
        }
        const text = body.toString("utf8");
        let msg: unknown;
        try {
          msg = JSON.parse(text);
        } catch {
          writeJSONRPCErrorStatus(res, 400, null, PARSE_ERROR, "request body is not valid json");
          return;
        }
        const m = (msg !== null && typeof msg === "object" && !Array.isArray(msg) ? msg : {}) as Record<
          string,
          unknown
        >;
        const method = typeof m.method === "string" ? m.method : "";
        if (rejectVersion(method === "initialize")) return;

        const hasID = m.id !== undefined && m.id !== null;
        // A client-to-server response (no method, id + result/error) is
        // acknowledged with 202 and no body, per the streamable-HTTP rules.
        if (method === "" && hasID) {
          res.writeHead(202);
          res.end();
          return;
        }

        // The request's context ends when the client disconnects.
        const ac = new AbortController();
        req.on("close", () => {
          if (!res.writableEnded) ac.abort();
        });

        const respMsg = await srv.handleMessage(ac.signal, text);
        if (respMsg === null) {
          // A notification: 202 Accepted, no body. In stateless mode no
          // Mcp-Session-Id is ever minted, so none is echoed on initialize.
          res.writeHead(202);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(goMarshal(respMsg) + "\n"); // json.Encoder.Encode appends a newline
        return;
      }
      case "GET": {
        if (rejectVersion(false)) return;
        // Stateless server: a standalone SSE listening stream, held open until
        // the client goes away (no notifications are ever broadcast here).
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          Connection: "keep-alive",
          "Cache-Control": "no-cache",
        });
        await new Promise<void>((resolve) => {
          req.on("close", resolve);
          res.on("close", resolve);
        });
        return;
      }
      case "DELETE": {
        if (rejectVersion(false)) return;
        // StatelessSessionIdManager.Terminate is a no-op, so DELETE answers 200.
        res.writeHead(200);
        res.end();
        return;
      }
      case "HEAD": {
        res.writeHead(200);
        res.end();
        return;
      }
      default:
        writeHTTPError(res, "404 page not found", 404);
        return;
    }
  };
}

function firstHeaderValue(v: string | string[] | undefined): string {
  if (Array.isArray(v)) return v[0] ?? "";
  return v ?? "";
}

// serveHTTP serves srv as MCP streamable HTTP on ln until ln is closed. The
// server runs stateless: one plugin socket fronts one daemon, so there is no
// session to hold across requests.
export function serveHTTP(ln: net.Server, srv: MCPServer): Promise<void> {
  const handler = streamableHTTPHandler(srv);
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  return new Promise<void>((resolve, reject) => {
    // Adopt the already-listening net server (a Unix socket or loopback test
    // socket) by forwarding its connections to the HTTP server; per-call
    // deadlines come from the client side.
    const onConnection = (sock: net.Socket) => {
      server.emit("connection", sock);
    };
    server.once("error", reject);
    ln.on("connection", onConnection);
    ln.once("error", reject);
    ln.once("close", () => {
      ln.off("connection", onConnection);
      server.close();
      resolve();
    });
  });
}

// serveStdio serves srv over the given pipes until the signal aborts or the
// input ends. Frames are plain newline-delimited JSON-RPC; notifications get
// no response.
export async function serveStdio(
  signal: AbortSignal | undefined,
  stdin: Readable,
  stdout: Writable,
  srv: MCPServer,
): Promise<void> {
  if (signal?.aborted) throw new Error(ctxErrText(signal));
  const lines = new LineScanner(stdin, Number.MAX_SAFE_INTEGER); // bufio.Reader.ReadString is unbounded
  for (;;) {
    if (signal?.aborted) throw new Error(ctxErrText(signal));
    const line = await raceAbort(lines.readLine(), signal);
    if (line === null) return; // EOF
    if (line.trim() === "") continue;
    const resp = await srv.handleMessage(signal, line);
    if (resp !== null) {
      await new Promise<void>((resolve, reject) => {
        stdout.write(goMarshal(resp) + "\n", (err) => (err ? reject(err) : resolve()));
      });
    }
  }
}

async function raceAbort<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      const onAbort = () => reject(new Error(ctxErrText(signal)));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }),
  ]);
}

// serve blocks serving tools over the transport selected by the environment:
// stdio when NINE_MCP_TRANSPORT=stdio, otherwise streamable HTTP on
// NINE_PLUGIN_SOCKET. It returns only on transport failure; SIGTERM/SIGINT
// stop it cleanly and remove the socket. It is the body of `nine mcp serve
// <name>`, spawned by the plugin manager, not run by hand.
export async function serve(
  name: string,
  version: string,
  tools: ServerTool[],
  handlers: Map<string, Handler>,
): Promise<void> {
  const srv = newServer(name, version, tools, handlers);

  if (process.env[TransportEnv] === TransportStdio) {
    // signal.NotifyContext(SIGTERM, SIGINT)
    const ac = new AbortController();
    const onSig = () => ac.abort();
    process.once("SIGTERM", onSig);
    process.once("SIGINT", onSig);
    try {
      await serveStdio(ac.signal, process.stdin, process.stdout, srv);
    } finally {
      process.off("SIGTERM", onSig);
      process.off("SIGINT", onSig);
    }
    return;
  }

  const socketPath = process.env[SocketEnv] ?? "";
  if (socketPath === "") {
    throw new Error(
      `mcp serve: ${SocketEnv} is not set and ${TransportEnv} is not ${JSON.stringify(TransportStdio)} — this subcommand is spawned by the daemon, not run directly`,
    );
  }
  try {
    fs.rmSync(socketPath); // clear a stale socket before listening
  } catch {
    //nolint:errcheck // best-effort
  }
  const ln = net.createServer();
  await new Promise<void>((resolve, reject) => {
    ln.once("error", (err) => reject(new Error(`mcp serve: listen ${socketPath}: ${err.message}`)));
    ln.listen(socketPath, () => resolve());
  });

  const onSig = () => {
    ln.close();
    try {
      fs.rmSync(socketPath);
    } catch {
      //nolint:errcheck
    }
    process.exit(0);
  };
  process.on("SIGTERM", onSig);
  process.on("SIGINT", onSig);

  try {
    await serveHTTP(ln, srv);
  } finally {
    try {
      fs.rmSync(socketPath);
    } catch {
      //nolint:errcheck
    }
  }
}
