// Ported from internal/api/websocket.go — the WebSocket transport.
//
// The WebSocket transport (spec/contracts/api.md API-STREAM-3) carries the same
// events as the SSE stream, as JSON text messages with a `type` field, and adds
// the direction SSE lacks: a client sends turns, and answers an interactive
// session's questions, over the connection it is watching.
//
// It lives outside the OpenAPI document, which cannot describe a WebSocket, and
// outside /api/v1, as the contract specifies. It is mounted on the same mux, so
// authentication, rate limiting and request logging apply to the upgrade
// request exactly as they do to every other route.
//
// coder/websocket → the `ws` package; the accept/read/write/ping/close surface
// is wrapped in WsConn below to keep the Go call shapes.
import { Buffer } from "node:buffer";
import { WebSocket, WebSocketServer } from "ws";

import * as protocol from "../protocol/index.js";
import { getCORSOrigins } from "../config/index.js";
import { log } from "../util/logger.js";
import { WaitGroup } from "../util/waitgroup.js";
// TS2307 until handlers_conversations.ts lands: toStreamEvent and watchFeed
// are the shared SSE/WS event mapping and the watched-connection interface.
// toStreamEvent is imported dynamically (not at module-eval time) so that
// server.ts, which imports this file, never pulls a prototype-assigning
// handler module into its own evaluation — that would hit the Server class
// binding before initialization.
import type { watchFeed } from "./handlers_conversations.js";
import { errNotFound, errorBody } from "./strict.js";
import {
  afterFunc,
  jsonEncode,
  sleep,
  withTimeout,
  writeError,
  type Context,
  type Request,
  type ResponseWriter,
  type Server,
} from "./server.js";

/** wsPath is the WebSocket route for one conversation. */
export const wsPath = "/ws/v1/conversations/{id}/messages";

// Tuning for one WebSocket session. Variables rather than constants so tests
// can shorten them.

/** wsPingInterval is how often the server pings. A peer that stops answering is closed; it also keeps an idle connection open through proxies. */
export let wsPingIntervalMs = 30_000; // wsPingInterval = 30 * time.Second
/** wsWriteTimeout bounds one write. A client that stops reading is closed rather than allowed to stall the daemon feed behind it. */
export let wsWriteTimeoutMs = 10_000; // wsWriteTimeout = 10 * time.Second

/**
 * wsReadLimit bounds one client message. A turn's text is the largest thing a
 * client sends; 1 MiB is far above any prompt and far below a memory problem.
 */
export const wsReadLimit = 1 << 20;

/** wsClientMessage is everything a client may send. Type selects which fields apply. */
export interface wsClientMessage {
  type: string;
  /** user_turn */
  text?: string;
  force_think?: boolean;
  /** human_input_answer */
  request_id?: string;
  answer?: string;
  /** cancel carries no fields: it cancels the conversation's running turn. */
}

/** StreamConnected is the hand-written stand-in for apigen.StreamConnected. */
export interface StreamConnected {
  agent_id: string;
  message: string;
}

/** Rejects with this when a read/write is aborted by its context (Go's context.Canceled). */
class CanceledError extends Error {
  constructor() {
    super("context canceled");
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// The ws wrapper
// ---------------------------------------------------------------------------

type Incoming = { binary: boolean; data: Buffer };

/**
 * WsConn wraps a ws WebSocket with coder/websocket's synchronous-looking
 * read/write/ping/close, made context-aware.
 */
class WsConn {
  private ws: WebSocket;
  private queue: Incoming[] = [];
  private waiters: Array<{
    resolve: (m: Incoming) => void;
    reject: (e: Error) => void;
    onAbort: () => void;
  }> = [];
  private closed = false;
  private closeErr: Error | null = null;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (data: Buffer, isBinary: boolean) => {
      const m: Incoming = { binary: isBinary, data };
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter.resolve(m);
      } else {
        this.queue.push(m);
      }
    });
    ws.on("close", () => this.onClose());
    ws.on("error", () => this.onClose());
  }

  private onClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeErr = this.closeErr ?? new Error("connection closed");
    for (const w of this.waiters.splice(0)) w.reject(this.closeErr);
  }

  /** conn.Read(ctx): one message; rejects on close or ctx cancel. */
  read(ctx: Context): Promise<Incoming> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(this.closeErr ?? new Error("connection closed"));
    const sig = ctx.signal;
    if (sig.aborted) return Promise.reject(ctx.err() ?? new CanceledError());
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const i = this.waiters.findIndex((w) => w.onAbort === onAbort);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(ctx.err() ?? new CanceledError());
      };
      this.waiters.push({ resolve, reject, onAbort });
      sig.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** conn.Write(ctx, type, data). */
  write(ctx: Context, data: Buffer, binary: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(this.closeErr ?? new Error("connection closed"));
      const sig = ctx.signal;
      if (sig.aborted) return reject(ctx.err() ?? new CanceledError());
      const onAbort = () => {
        sig.removeEventListener("abort", onAbort);
        reject(ctx.err() ?? new CanceledError());
      };
      sig.addEventListener("abort", onAbort, { once: true });
      this.ws.send(data, { binary }, (err) => {
        sig.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve();
      });
    });
  }

  /** conn.Ping(ctx). */
  ping(ctx: Context): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(this.closeErr ?? new Error("connection closed"));
      const sig = ctx.signal;
      if (sig.aborted) return reject(ctx.err() ?? new CanceledError());
      const onAbort = () => {
        sig.removeEventListener("abort", onAbort);
        reject(ctx.err() ?? new CanceledError());
      };
      sig.addEventListener("abort", onAbort, { once: true });
      this.ws.ping(() => {
        sig.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }

  /** conn.Close(status, reason). */
  close(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close(code, reason);
    } catch {
      // already gone
    }
  }
}

// One noServer WebSocketServer shared by every upgrade; maxPayload enforces
// wsReadLimit per message (coder/websocket's SetReadLimit closes with 1009).
const wss = new WebSocketServer({ noServer: true, maxPayload: wsReadLimit, perMessageDeflate: false });

/**
 * handleWebSocket upgrades a request to a WebSocket that follows one
 * conversation.
 *
 * The daemon accepts the watch before the upgrade, so an unknown conversation
 * is an ordinary 404 response rather than a connection that opens and then
 * closes — the same guarantee the SSE stream gives.
 */
export async function handleWebSocket(s: Server, w: ResponseWriter, r: Request): Promise<void> {
  const id = r.pathValue("id");
  if (id === "") {
    writeError(w, 400, "invalid_request", "missing conversation id", null);
    return;
  }

  let cl: protocol.Client;
  try {
    cl = await s.getDaemonClient();
  } catch (err) {
    writeError(w, 503, "service_unavailable", errMsg(err), null);
    return;
  }
  try {
    await cl.watch(id);
  } catch (err) {
    cl.close();
    if (errNotFound(err)) {
      writeError(w, 404, "not_found", "conversation not found", { id });
      return;
    }
    writeError(w, 500, "server_error", errMsg(err), null);
    return;
  }

  // The server's read and write timeouts do not end the connection: in Go the
  // hijacked socket keeps their deadlines but the library replaces them on
  // every read and write; in Node the upgraded socket is detached from the
  // HTTP server, so no deadline applies. The ping below is what detects a
  // dead peer.
  const conn = await acceptWebSocket(s, w, r);
  if (!conn) {
    // Accept has already written the refusal (a bad handshake, or an origin
    // the CORS configuration does not allow).
    cl.close();
    return;
  }

  const ws = new WsSession(s, id, conn, cl as unknown as watchFeed);
  await ws.run(r.context());
}

interface AcceptOptions {
  insecureSkipVerify: boolean;
  originPatterns: string[];
}

/**
 * wsAcceptOptions derives origin checking from the CORS configuration, so the
 * two cannot disagree about which browser origins may reach the API. A request
 * with no Origin header — any non-browser client — is not origin-checked.
 */
export function wsAcceptOptions(s: Server): AcceptOptions {
  const opts: AcceptOptions = { insecureSkipVerify: false, originPatterns: [] };
  for (const o of getCORSOrigins(s.config)) {
    if (o === "*") {
      opts.insecureSkipVerify = true;
      return opts;
    }
    // An origin is configured as scheme://host[:port]; the check matches the
    // host part.
    try {
      const u = new URL(o);
      if (u.host !== "") opts.originPatterns.push(u.host);
      else opts.originPatterns.push(o);
    } catch {
      opts.originPatterns.push(o);
    }
  }
  return opts;
}

/** Glob match of an origin's host against the configured patterns. */
function originAllowed(origin: string, patterns: string[]): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  const host = u.host;
  for (const p of patterns) {
    const re = new RegExp(
      "^" + p.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$",
    );
    if (re.test(host)) return true;
  }
  return false;
}

async function acceptWebSocket(s: Server, w: ResponseWriter, r: Request): Promise<WsConn | null> {
  const opts = wsAcceptOptions(s);
  const origin = r.header.get("Origin");
  if (origin !== "" && !opts.insecureSkipVerify && !originAllowed(origin, opts.originPatterns)) {
    // coder/websocket refuses a disallowed origin with a 403.
    w.header.set("Content-Type", "text/plain; charset=utf-8");
    w.writeHeader(403);
    w.end("websocket: the request's Origin header is not allowed by the server\n");
    return null;
  }
  if (!r.upgrade) return null;
  const { socket, head } = r.upgrade;
  return new Promise<WsConn | null>((resolve) => {
    let settled = false;
    const done = (v: WsConn | null) => {
      if (!settled) {
        settled = true;
        socket.removeListener("close", onSocketClose);
        resolve(v);
      }
    };
    // ws aborts a bad handshake itself (400 + socket destroy); treat a close
    // before the callback as the refusal.
    const onSocketClose = () => done(null);
    socket.once("close", onSocketClose);
    wss.handleUpgrade(r.raw, socket, head, (ws) => {
      done(new WsConn(ws));
    });
  });
}

// ---------------------------------------------------------------------------
// One open WebSocket and the daemon watch behind it
// ---------------------------------------------------------------------------

class WsSession {
  // turns tracks in-flight turn submissions so run can wait for them.
  private turns = new WaitGroup();

  constructor(
    private server: Server,
    private agentID: string,
    private conn: WsConn,
    private feed: watchFeed,
  ) {}

  /**
   * run serves the connection until the client leaves, the daemon ends the
   * watch, or a ping or write fails.
   */
  async run(parent: Context): Promise<void> {
    const { ctx, cancel } = parent.child();
    try {
      await this.send(ctx, "connected", {
        message: "stream connected",
        agent_id: this.agentID,
      } satisfies StreamConnected);

      void this.forwardFeed(ctx, cancel);
      void this.pingLoop(ctx, cancel);

      for (;;) {
        let msg: Incoming;
        try {
          msg = await this.conn.read(ctx);
        } catch {
          return;
        }
        if (msg.binary) {
          await this.sendError(ctx, "invalid_request", "messages must be JSON text");
          continue;
        }
        let m: wsClientMessage;
        try {
          m = JSON.parse(msg.data.toString("utf8")) as wsClientMessage;
        } catch (err) {
          await this.sendError(ctx, "invalid_request", "invalid JSON: " + errMsg(err));
          continue;
        }
        await this.handle(ctx, m);
      }
    } finally {
      cancel();
      this.feed.close();
      await this.turns.wait();
      this.conn.close(1000, ""); // websocket.StatusNormalClosure
    }
  }

  /**
   * forwardFeed relays the daemon's watch feed to the client. When the daemon
   * ends it the client is told why and the connection is closed, rather than
   * left open on a feed that will never speak again.
   */
  private async forwardFeed(ctx: Context, cancel: () => void): Promise<void> {
    try {
      for (;;) {
        const m = await this.feed.nextEvent();
        const [name, payload, ok] = await toWSEvent(m);
        if (ok) {
          if (!(await this.send(ctx, name, payload))) return;
        }
      }
    } catch (err) {
      if (!ctx.err()) {
        await this.sendError(ctx, "service_unavailable", "daemon closed the stream: " + errMsg(err));
        this.conn.close(1001, "daemon closed the stream"); // StatusGoingAway
      }
    } finally {
      cancel();
    }
  }

  private async pingLoop(ctx: Context, cancel: () => void): Promise<void> {
    while (!ctx.err()) {
      if (!(await sleep(wsPingIntervalMs, ctx.signal))) return;
      const [pctx, stop] = withTimeout(ctx, wsWriteTimeoutMs);
      try {
        await this.conn.ping(pctx);
      } catch {
        cancel();
        return;
      } finally {
        stop();
      }
    }
  }

  /** handle acts on one client message. */
  private async handle(ctx: Context, msg: wsClientMessage): Promise<void> {
    switch (msg.type) {
      case "user_turn": {
        if ((msg.text ?? "").trim() === "") {
          await this.sendError(ctx, "invalid_request", "user_turn requires text");
          return;
        }
        this.turns.add(1);
        void (async () => {
          try {
            await this.submitTurn(ctx, msg.text ?? "", msg.force_think === true);
          } finally {
            this.turns.done();
          }
        })();
        return;
      }
      case "human_input_answer": {
        if (!msg.request_id) {
          await this.sendError(ctx, "invalid_request", "human_input_answer requires request_id");
          return;
        }
        let cl: protocol.Client;
        try {
          cl = await this.server.getDaemonClient();
        } catch (err) {
          await this.sendError(ctx, "service_unavailable", errMsg(err));
          return;
        }
        try {
          await cl.answerHuman(this.agentID, msg.request_id, msg.answer ?? "");
        } catch (err) {
          const code = errNotFound(err) ? "not_found" : "server_error";
          await this.sendError(ctx, code, errMsg(err));
          return;
        } finally {
          cl.close();
        }
        await this.send(ctx, "human_input_answered", { request_id: msg.request_id });
        return;
      }
      case "cancel": {
        let cl: protocol.Client;
        try {
          cl = await this.server.getDaemonClient();
        } catch (err) {
          await this.sendError(ctx, "service_unavailable", errMsg(err));
          return;
        }
        let cancelled: boolean;
        try {
          cancelled = await cl.cancelTurn(this.agentID);
        } catch (err) {
          const code = errNotFound(err) ? "not_found" : "server_error";
          await this.sendError(ctx, code, errMsg(err));
          return;
        } finally {
          cl.close();
        }
        // The turn's end reaches the client through the watch, as an error
        // "turn cancelled"; this only says whether there was one to cancel.
        await this.send(ctx, "cancel", { cancelled });
        return;
      }
      default:
        await this.sendError(
          ctx,
          "invalid_request",
          "unknown message type " + strconvQuote(msg.type ?? "") +
            "; expected user_turn, human_input_answer or cancel",
        );
    }
  }

  /**
   * submitTurn runs one turn on its own daemon connection. The turn's events
   * and outcome reach the client through the watch, like any other turn's, so
   * only a submission that did not become a turn now — queued behind a
   * running one, or refused — is reported here.
   */
  private async submitTurn(ctx: Context, text: string, forceThink: boolean): Promise<void> {
    let cl: protocol.Client;
    try {
      cl = await this.server.getDaemonClient();
    } catch (err) {
      await this.sendError(ctx, "service_unavailable", errMsg(err));
      return;
    }
    // Closing the connection is what abandons a turn the client stopped
    // waiting for; the daemon still finishes it.
    const stop = afterFunc(ctx, () => cl.close());
    try {
      const [outcome, detail, err] = await cl.submitTurn(this.agentID, text, forceThink);
      if (err) {
        if (ctx.err()) return;
        const code = errNotFound(err) ? "not_found" : "server_error";
        await this.sendError(ctx, code, errMsg(err));
        return;
      }
      if (outcome === protocol.TurnOutcome.Queued) {
        await this.send(ctx, "queued", { text: detail });
      }
    } finally {
      if (stop()) cl.close();
    }
  }

  /**
   * send writes one event as a flat JSON object: the payload's fields with
   * "type" added. It reports whether the write succeeded; a failed write closes
   * the connection, since a client that cannot be written to is gone.
   */
  private async send(ctx: Context, typ: string, payload: unknown): Promise<boolean> {
    let b: Buffer;
    try {
      b = wsEncode(typ, payload);
    } catch (err) {
      log.warn("websocket: encode event", "type", typ, "err", err);
      return true;
    }
    const [wctx, stop] = withTimeout(ctx, wsWriteTimeoutMs);
    try {
      await this.conn.write(wctx, b, false);
      return true;
    } catch (err) {
      // errors.Is(err, context.Canceled): a canceled write does not close.
      if (!(err instanceof CanceledError)) {
        this.conn.close(1008, "write failed"); // StatusPolicyViolation
      }
      return false;
    } finally {
      stop();
    }
  }

  private async sendError(ctx: Context, code: string, message: string): Promise<void> {
    await this.send(ctx, "error", errorBody(code, message, null));
  }
}

/**
 * wsEncode flattens payload into an object carrying "type". The payloads are
 * the SSE event schemas, so the two transports agree field for field; an error
 * keeps its "error" envelope, giving {"type":"error","error":{...}}.
 *
 * Go marshals the intermediate map[string]json.RawMessage, so the output keys
 * are sorted; jsonEncode applies encoding/json's HTML escaping.
 */
export function wsEncode(typ: string, payload: unknown): Buffer {
  const fields = JSON.parse(jsonEncode(payload)) as Record<string, unknown>;
  fields["type"] = typ;
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(fields).sort()) sorted[k] = fields[k];
  return Buffer.from(jsonEncode(sorted), "utf8");
}

/**
 * toWSEvent is toStreamEvent plus the one event only the WebSocket can act on:
 * a question from an interactive session, which a client answers with
 * human_input_answer on the same connection.
 */
export async function toWSEvent(m: protocol.Msg): Promise<[string, unknown, boolean]> {
  if (m.type === protocol.TypeHumanInputRequired) {
    const e: wsHumanInput = {
      request_id: m.request_id ?? "",
      question: m.question ?? "",
    };
    if (m.options && m.options.length > 0) e.options = m.options;
    if (m.timeout_seconds) e.timeout_seconds = m.timeout_seconds;
    if (m.origin) e.origin = m.origin;
    return ["human_input_required", e, true];
  }
  const { toStreamEvent } = await import("./handlers_conversations.js");
  return toStreamEvent(m);
}

export interface wsHumanInput {
  request_id: string;
  question: string;
  options?: string[];
  timeout_seconds?: number;
  origin?: string;
}

/**
 * strconvQuote quotes a client-supplied type for an error message, bounding its
 * length so a large bogus field is not echoed back whole.
 */
export function strconvQuote(s: string): string {
  const max = 64;
  let v = s;
  if (Buffer.byteLength(v, "utf8") > max) {
    // Go slices bytes: s[:64] + "…" (which may itself split a rune).
    v = Buffer.from(v, "utf8").subarray(0, max).toString("utf8") + "…";
  }
  return jsonEncode(v);
}
