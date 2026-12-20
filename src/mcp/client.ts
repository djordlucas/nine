import {
  formatDurationMs,
  goMarshal,
  handshakeTimeoutMs,
  protocolVersionFor,
  ProtocolVersionHTTP,
  ctxErrText,
  type ServerSpec,
} from "./mcp.js";
import { flattenContent, type Content } from "./content.js";
import { dialHTTP, dialSocket } from "./http.js";
import { dialStdio } from "./stdio.js";

// Conn is one connection to an MCP server, over any transport. The client is
// written against this so the handshake, tool calls, and call translation are
// shared: only how bytes move differs between a spawned server, a hosted one,
// and a first-party plugin on a Unix socket.
//
// context.Context maps to AbortSignal: cancellation matters on Call, so the
// signal is the first parameter there.
export interface Conn {
  call(signal: AbortSignal | undefined, method: string, params: unknown): Promise<unknown>;
  notify(method: string, params: unknown): Promise<void>;
  stop(): Promise<Error | null>;
  // exited resolves when the connection is finished — for stdio, when the
  // server process dies; for HTTP, only on stop, since there is no process to
  // lose. (Go's `<-chan struct{}` done signal maps to a promise: it is closed
  // exactly once and only ever waited on.)
  exited(): Promise<void>;
  stoppedDeliberately(): Promise<boolean>;
  // spillDir is where binary content parts are written (R-PLUG.15b). Empty
  // falls back to NINE_PLUGIN_CACHE_DIR, then to reporting the part unsaved.
  spillDir(): string;
}

/** ConnOption configures one connection. */
export type ConnOption = (c: { spillDir: string }) => void;

/** applyConnOpts applies options to a fresh config (Go's connConfig). Internal. */
export function applyConnOpts(opts: ConnOption[]): { spillDir: string } {
  const cfg = { spillDir: "" };
  for (const o of opts) o(cfg);
  return cfg;
}

/** withSpillDir sets the directory binary content parts are written to. */
export function withSpillDir(dir: string): ConnOption {
  return (c) => {
    c.spillDir = dir;
  };
}

/** Tool is one tool as an MCP server describes it. */
export interface Tool {
  name: string;
  description: string;
  inputSchema?: unknown; // MCP spells it camelCase
}

// dial opens the transport the spec asks for. The rest of the client is
// transport-agnostic from here on.
export async function dial(spec: ServerSpec, opts: ConnOption[] = []): Promise<Conn> {
  if (spec.socket) {
    return dialSocket(spec.socket, opts);
  }
  if (spec.url) {
    return dialHTTP(spec.url, spec.headers, opts);
  }
  const env: string[] = [];
  for (const [k, v] of Object.entries(spec.env ?? {})) {
    env.push(k + "=" + v);
  }
  return dialStdio(spec.command ?? "", spec.args ?? [], env, opts);
}

/** The result of a successful connect: the live connection and what it advertises. */
export interface ConnectResult {
  conn: Conn;
  tools: Tool[];
}

// connect spawns or reaches the server and completes the MCP handshake —
// initialize → notifications/initialized → tools/list — returning the live
// connection and what it advertises. On any failure the connection is torn
// down, so a half-initialized server is never left running.
export async function connect(signal: AbortSignal | undefined, spec: ServerSpec): Promise<ConnectResult> {
  const conn = await dial(spec);

  // A stdio read blocks until the next line arrives and cannot be interrupted
  // by a signal, so the deadline is enforced by tearing the connection down:
  // stop() closes stdin, the server exits, and the blocked read returns.
  // Without this a server that accepts input and never replies would hang the
  // handshake forever, and with it the caller's boot.
  let handshakeDone = false;
  const onAbort = () => {
    if (!handshakeDone) void conn.stop(); // best-effort: unblock the handshake
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const fail = (err: unknown): never => {
    void conn.stop(); // best-effort teardown on a failed handshake
    if (signal?.aborted) {
      throw new Error(`handshake timed out after ${formatDurationMs(handshakeTimeoutMs())}: ${ctxErrText(signal)}`);
    }
    throw err;
  };
  try {
    const version = spec.nine_version || "unknown";
    const tools = await handshake(signal, conn, protocolVersionFor(spec), "nine", version);
    return { conn, tools };
  } catch (err) {
    return fail(err);
  } finally {
    handshakeDone = true;
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

// connectSocket completes the MCP handshake with a first-party server listening
// on a Unix socket (streamable HTTP), the transport the plugin manager uses
// for subprocess plugins that speak MCP (adr/modular_nine.md §9.6).
export async function connectSocket(
  signal: AbortSignal | undefined,
  socketPath: string,
  nineVersion: string,
): Promise<ConnectResult> {
  const conn = dialSocket(socketPath);
  let handshakeDone = false;
  const onAbort = () => {
    if (!handshakeDone) void conn.stop();
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    if (nineVersion === "") {
      nineVersion = "unknown";
    }
    const tools = await handshake(signal, conn, ProtocolVersionHTTP, "nine", nineVersion);
    return { conn, tools };
  } catch (err) {
    void conn.stop();
    throw err;
  } finally {
    handshakeDone = true;
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

// handshake runs initialize → notifications/initialized → tools/list on an
// open connection and returns the advertised tools.
export async function handshake(
  signal: AbortSignal | undefined,
  conn: Conn,
  protocolVersion: string,
  clientName: string,
  clientVersion: string,
): Promise<Tool[]> {
  try {
    await conn.call(signal, "initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: clientName, version: clientVersion },
    });
  } catch (err) {
    throw new Error(`initialize: ${(err as Error).message}`);
  }
  try {
    await conn.notify("notifications/initialized", null);
  } catch (err) {
    throw new Error(`initialized notification: ${(err as Error).message}`);
  }

  let raw: unknown;
  try {
    raw = await conn.call(signal, "tools/list", {});
  } catch (err) {
    throw new Error(`tools/list: ${(err as Error).message}`);
  }
  let listed: { tools?: Tool[] } | null;
  try {
    if (raw === undefined) throw new Error("unexpected end of JSON input"); // Go: unmarshal of nil RawMessage fails
    listed = JSON.parse(goMarshal(raw)) as { tools?: Tool[] } | null;
  } catch (err) {
    throw new Error(`parse tools/list: ${(err as Error).message}`);
  }
  return listed?.tools ?? [];
}

// callTool performs one tools/call and flattens the MCP content array to the
// single string Nine's tool contract returns.
//
// Every part survives in some form — see flattenContent. An MCP tool reports
// failure in-band via isError; the caller wants an error, so the model sees a
// failed tool call rather than prose that happens to describe a failure.
export async function callTool(
  signal: AbortSignal | undefined,
  conn: Conn,
  tool: string,
  args: unknown,
): Promise<string> {
  const raw = await conn.call(signal, "tools/call", {
    name: tool,
    arguments: args,
  });

  if (raw === undefined) {
    // Go: json.Unmarshal(nil, &result) fails — an absent result is a parse error.
    throw new Error("parse tools/call response: unexpected end of JSON input");
  }
  const result = raw as { content?: Content[]; isError?: boolean };

  const text = await flattenContent(tool, result.content ?? [], conn.spillDir());
  if (result.isError) {
    throw new Error(`${tool}: ${text}`);
  }
  return text;
}
