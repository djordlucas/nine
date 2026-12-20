import http from "node:http";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import { Mutex } from "../util/mutex.js";
import { ProtocolVersionHTTP, abortReasonText, goMarshal, hasParams } from "./mcp.js";
import { HeaderRequestID, requestIDFromContext } from "./requestid.js";
import { applyConnOpts, type Conn, type ConnOption } from "./client.js";
import { LineScanner, scannerMaxBytes, type rpcError } from "./stdio.js";

// The streamable-HTTP MCP transport (MCP revision 2025-03-26), for servers
// reached at a URL and for first-party servers on a Unix socket. Hosted MCP
// services never run locally, so stdio cannot reach them at all.
//
// The shape is a single endpoint that takes a JSON-RPC request by POST and
// answers in one of two ways: a plain JSON body, or an SSE stream carrying the
// response among other events. A server picks per request, so a client has to
// accept both — that dual response is the whole of what makes this transport
// "streamable".
//
// Two headers carry state across requests: the server may issue an
// Mcp-Session-Id on initialize which every later request must echo, and the
// negotiated protocol version rides along the same way.

export const EndpointPath = "/mcp"; // mcp-go's default; the socket client posts here

const sessionHeader = "Mcp-Session-Id";
const versionHeader = "MCP-Protocol-Version";
const httpTimeoutMs = 120 * 1000; // http.Client{Timeout: 120s}, covering body reads too
const sseContentType = "text/event-stream";

interface httpTarget {
  url: string; // as Go's c.url, for error messages
  socketPath?: string;
  protocol?: string;
  hostname?: string;
  port?: string;
  path?: string;
}

// withDeadline combines the caller's signal with the 120s client timeout into
// one AbortSignal (Go's http.Client.Timeout covers the whole request,
// including reading the body, so the timer lives until the body is drained).
function withDeadline(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; clear: () => void } {
  const ac = new AbortController();
  const onAbort = () => ac.abort(new Error(abortReasonText(signal!.reason)));
  if (signal) {
    if (signal.aborted) ac.abort(new Error(abortReasonText(signal.reason)));
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(
    () => ac.abort(new Error("context deadline exceeded (Client.Timeout exceeded while awaiting headers)")),
    ms,
  );
  if (typeof timer.unref === "function") timer.unref();
  return {
    signal: ac.signal,
    clear: () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    },
  };
}

function firstHeader(v: string | string[] | undefined): string {
  if (Array.isArray(v)) return v[0] ?? "";
  return v ?? "";
}

// httpConn speaks streamable HTTP to one server: either a hosted URL or a
// Unix socket (dialSocket), which is how the manager reaches a first-party
// subprocess plugin that speaks MCP.
class HttpConn implements Conn {
  private target: httpTarget;
  private headers: Record<string, string> | undefined;
  private spillDirValue: string;
  private agent: http.Agent;

  private mu = new Mutex();
  private nextID = 0;
  private sessionID = "";
  private closed = false;

  // done resolves on stop. An HTTP server has no process to outlive us, so this
  // is the only way it "exits" — which keeps the connection interface uniform
  // with stdio without pretending there is a child to watch.
  private done: Promise<void>;
  private resolveDone!: () => void;
  private stopPromise: Promise<Error | null> | null = null;

  constructor(target: httpTarget, headers: Record<string, string> | undefined, spillDir: string) {
    this.target = target;
    this.headers = headers;
    this.spillDirValue = spillDir;
    this.agent = new http.Agent({ keepAlive: true });
    this.done = new Promise<void>((resolve) => {
      this.resolveDone = resolve;
    });
  }

  exited(): Promise<void> {
    return this.done;
  }

  spillDir(): string {
    return this.spillDirValue;
  }

  async stoppedDeliberately(): Promise<boolean> {
    return this.mu.withLock(() => this.closed);
  }

  stop(): Promise<Error | null> {
    if (!this.stopPromise) {
      this.stopPromise = (async () => {
        await this.mu.withLock(() => {
          this.closed = true;
        });
        this.agent.destroy(); // CloseIdleConnections
        this.resolveDone();
        return null;
      })();
    }
    return this.stopPromise;
  }

  // call sends one JSON-RPC request and returns its result.
  async call(signal: AbortSignal | undefined, method: string, params: unknown): Promise<unknown> {
    const id = await this.mu.withLock(() => {
      if (this.closed) {
        throw new Error("MCP connection stopped");
      }
      this.nextID += 1;
      return this.nextID;
    });

    const req: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (hasParams(params)) req.params = params;
    const body = goMarshal(req);

    const requestID = requestIDFromContext(signal);
    const dl = withDeadline(signal, httpTimeoutMs);
    try {
      const resp = await this.post(dl.signal, body, requestID);

      // initialize is where a server hands out the session it wants echoed back.
      const sid = firstHeader(resp.headers[sessionHeader.toLowerCase()]);
      if (sid !== "") {
        await this.mu.withLock(() => {
          this.sessionID = sid;
        });
      }

      const status = resp.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        const snippet = await readLimited(resp, 512);
        throw new Error(`HTTP ${status} ${resp.statusMessage ?? ""}: ${snippet.trim()}`);
      }

      const contentType = firstHeader(resp.headers["content-type"]);
      if (contentType.includes(sseContentType)) {
        return await readJSONRPCFromSSE(resp, id);
      }
      const raw = (await readAll(resp)).toString("utf8");
      return resultFromJSONRPC(raw);
    } finally {
      dl.clear();
    }
  }

  // notify sends a JSON-RPC notification. A server acknowledges with 202 and no
  // body, so there is nothing to read back.
  async notify(method: string, params: unknown): Promise<void> {
    await this.mu.withLock(() => {
      if (this.closed) {
        throw new Error("MCP connection stopped");
      }
    });

    const notif: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (hasParams(params)) notif.params = params;
    const body = goMarshal(notif);

    // Go uses context.Background() here: the notification carries no caller
    // deadline.
    const dl = withDeadline(undefined, httpTimeoutMs);
    try {
      const resp = await this.post(dl.signal, body, "");
      await drainLimited(resp, 1 << 20); // drain so the connection can be reused
      const status = resp.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        throw new Error(`HTTP ${status} ${resp.statusMessage ?? ""}`);
      }
    } finally {
      dl.clear();
    }
  }

  // post issues one request with the headers this transport carries: the
  // operator's (typically an Authorization bearer), the negotiated protocol
  // version, and the session id once the server has issued one.
  private async post(signal: AbortSignal, body: string, requestID: string): Promise<IncomingMessage> {
    // Unlike stdio, HTTP can cancel one request without disturbing the next, so
    // the caller's signal rides the request directly.
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      // Both are accepted because the server chooses which to send per request.
      Accept: "application/json, " + sseContentType,
      [versionHeader]: ProtocolVersionHTTP,
    };
    // Carry the daemon's trace ID for log correlation where the transport can.
    if (requestID !== "") {
      headers[HeaderRequestID] = requestID;
    }
    for (const [k, v] of Object.entries(this.headers ?? {})) {
      headers[k] = v;
    }
    const sid = await this.mu.withLock(() => this.sessionID);
    if (sid !== "") {
      headers[sessionHeader] = sid;
    }

    const t = this.target;
    const opts: http.RequestOptions = { method: "POST", headers, agent: this.agent, signal };
    let mod: typeof http | typeof https = http;
    if (t.socketPath !== undefined) {
      opts.socketPath = t.socketPath;
      opts.path = EndpointPath;
      // The pseudo-host is ignored by the dialer, which always dials socketPath.
      headers["Host"] = "unix";
    } else {
      opts.protocol = t.protocol;
      opts.hostname = t.hostname;
      opts.port = t.port;
      opts.path = t.path;
      if (t.protocol === "https:") mod = https;
    }

    try {
      return await new Promise<IncomingMessage>((resolve, reject) => {
        const req = mod.request(opts, (res) => resolve(res));
        req.once("error", (err) => reject(err));
        req.end(body); // the request body rides the POST, as in Go's bytes.NewReader(body)
      });
    } catch (err) {
      throw new Error(`POST ${t.url}: ${(err as Error).message}`);
    }
  }
}

// dialHTTP reaches a hosted MCP server over streamable HTTP.
export function dialHTTP(url: string, headers: Record<string, string> | undefined, opts: ConnOption[] = []): Conn {
  const cfg = applyConnOpts(opts);
  const u = new URL(url);
  return new HttpConn(
    {
      url,
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === "https:" ? "443" : "80"),
      path: u.pathname + u.search,
    },
    headers,
    cfg.spillDir,
  );
}

// dialSocket speaks streamable HTTP to a server listening on a Unix socket,
// the default transport for first-party subprocess plugins (adr/modular_nine.md
// §9.6). The pseudo-host is ignored by the dialer, which always dials
// socketPath.
export function dialSocket(socketPath: string, opts: ConnOption[] = []): Conn {
  const cfg = applyConnOpts(opts);
  return new HttpConn({ url: "http://unix" + EndpointPath, socketPath }, undefined, cfg.spillDir);
}

// readJSONRPCFromSSE pulls our response out of an SSE stream, skipping events
// that are not it — a server may interleave notifications and progress on the
// same stream, and only the frame carrying our id is the answer.
async function readJSONRPCFromSSE(body: IncomingMessage, wantID: number): Promise<unknown> {
  const lines = new LineScanner(body, scannerMaxBytes);
  for (;;) {
    let line: string | null;
    try {
      line = await lines.readLine();
    } catch (err) {
      throw new Error(`read SSE stream: ${(err as Error).message}`);
    }
    if (line === null) {
      throw new Error(`SSE stream ended without a response to request ${wantID}`);
    }
    // SSE frames are `field: value`, separated by blank lines. Only data
    // carries the payload; event/id/retry are framing we do not need.
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload === "") continue;

    let probe: unknown;
    try {
      probe = JSON.parse(payload);
    } catch {
      continue; // not JSON-RPC; some servers send comments or keep-alives
    }
    if (probe === null || typeof probe !== "object" || Array.isArray(probe)) continue;
    const p = probe as { id?: unknown; result?: unknown; error?: unknown; method?: unknown };
    // A frame with a method is a request or notification from the server, not
    // our reply — even when it carries an id.
    if (p.method !== undefined && p.method !== null && p.method !== "") continue;
    if (typeof p.id !== "number" || p.id !== wantID) continue;
    if (p.error !== undefined && p.error !== null) {
      if (typeof p.error === "object" && !Array.isArray(p.error)) {
        const e = p.error as rpcError;
        throw new Error(`MCP error ${e.code}: ${e.message}`);
      }
      continue; // Go: unmarshal of a non-object error into *rpcError fails the whole frame
    }
    return p.result;
  }
}

// resultFromJSONRPC unwraps a plain (non-SSE) JSON-RPC response body.
function resultFromJSONRPC(raw: string): unknown {
  let resp: unknown;
  try {
    resp = JSON.parse(raw);
  } catch (err) {
    throw new Error(`unmarshal response: ${(err as Error).message}`);
  }
  if (resp !== null && typeof resp === "object" && !Array.isArray(resp)) {
    const r = resp as { result?: unknown; error?: unknown };
    if ("error" in r && r.error !== null) {
      if (typeof r.error !== "object" || Array.isArray(r.error)) {
        throw new Error("unmarshal response: json: cannot unmarshal error into Go value of type struct");
      }
      const e = r.error as rpcError;
      throw new Error(`MCP error ${e.code}: ${e.message}`);
    }
    return r.result;
  }
  // Go: unmarshal of a scalar into the response struct fails.
  throw new Error("unmarshal response: json: cannot unmarshal value into Go value of type struct");
}

/** readAll reads the whole body. */
async function readAll(res: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** readLimited reads at most limit bytes (io.LimitReader), then stops. */
async function readLimited(res: IncomingMessage, limit: number): Promise<string> {
  let buf = Buffer.alloc(0);
  try {
    for await (const chunk of res) {
      buf = Buffer.concat([buf, chunk as Buffer]);
      if (buf.length >= limit) {
        res.destroy();
        break;
      }
    }
  } catch {
    // best-effort snippet; the status line is what matters
  }
  return buf.subarray(0, limit).toString("utf8");
}

/** drainLimited consumes up to limit bytes so the connection can be reused. */
async function drainLimited(res: IncomingMessage, limit: number): Promise<void> {
  let n = 0;
  try {
    for await (const chunk of res) {
      n += (chunk as Buffer).length;
      if (n >= limit) {
        res.destroy();
        break;
      }
    }
  } catch {
    // drained best-effort, like Go's io.Copy(io.Discard, ...)
  }
}
