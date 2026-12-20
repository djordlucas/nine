// Ported from internal/api/handlers_conversations.go.
//
// Conversation endpoints. Each method implements one operation of
// apigen.StrictServerInterface, generated from internal/api/openapi.yaml.
//
// Go methods on *Server are attached by interface merging + prototype
// assignment (the runtime/handlers_*.ts pattern), since TypeScript splits the
// class across files. Handlers return the payload object directly; the
// generated router (apigen) maps it to its status — the `// 400` comments name
// the status each return produces.
import type { ServerResponse } from "node:http";

import * as apigen from "./apigen/api.gen.js";
import * as protocol from "../protocol/index.js";
import { Channel } from "../util/channel.js";
import { log } from "../util/logger.js";
import { Server } from "./server.js";
import { derefBool, errNotFound, errorBody, page } from "./strict.js";
import { paginate } from "./params.js";
import { nonEmpty } from "./handlers_journal.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    listConversations(ctx: AbortSignal | undefined, request: apigen.ListConversationsRequestObject): Promise<apigen.ListConversationsResponseObject>;
    createConversation(ctx: AbortSignal | undefined, request: apigen.CreateConversationRequestObject): Promise<apigen.CreateConversationResponseObject>;
    getConversation(ctx: AbortSignal | undefined, request: apigen.GetConversationRequestObject): Promise<apigen.GetConversationResponseObject>;
    setPlanMode(ctx: AbortSignal | undefined, request: apigen.SetPlanModeRequestObject): Promise<apigen.SetPlanModeResponseObject>;
    renameConversation(ctx: AbortSignal | undefined, request: apigen.RenameConversationRequestObject): Promise<apigen.RenameConversationResponseObject>;
    deleteConversation(ctx: AbortSignal | undefined, request: apigen.DeleteConversationRequestObject): Promise<apigen.DeleteConversationResponseObject>;
    stopConversation(ctx: AbortSignal | undefined, request: apigen.StopConversationRequestObject): Promise<apigen.StopConversationResponseObject>;
    sendMessage(ctx: AbortSignal | undefined, request: apigen.SendMessageRequestObject): Promise<apigen.SendMessageResponseObject>;
    getConversationContext(ctx: AbortSignal | undefined, request: apigen.GetConversationContextRequestObject): Promise<apigen.GetConversationContextResponseObject>;
    streamMessages(ctx: AbortSignal | undefined, request: apigen.StreamMessagesRequestObject): Promise<apigen.StreamMessagesResponseObject>;
    cancelTurn(ctx: AbortSignal | undefined, request: apigen.CancelTurnRequestObject): Promise<apigen.CancelTurnResponseObject>;
  }
}

// neverAbort stands in for a nil context: a signal that never fires.
const neverAbort = new AbortController().signal;

// toSignal normalizes the ctx the strict adapter passes — an AbortSignal per
// the handler signatures, but server.ts's Context at runtime, which exposes
// the signal as `.signal` — to an AbortSignal.
function toSignal(ctx: AbortSignal | undefined): AbortSignal {
  if (ctx instanceof AbortSignal) return ctx;
  const s = (ctx as unknown as { signal?: AbortSignal } | undefined)?.signal;
  return s ?? neverAbort;
}

patchClass(() => Server, "listConversations", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListConversationsRequestObject,
): Promise<apigen.ListConversationsResponseObject> {
  const [p, pageErr] = page(request.params.limit, request.params.offset);
  if (pageErr !== null) {
    return errorBody("invalid_request", pageErr.message, null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let sessions: protocol.SessionInfo[];
    try {
      sessions = await cl.listSessions();
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }

    const conversations: apigen.ConversationInfo[] = [];
    for (const sess of sessions) {
      // SessionInfo carries no role, plan mode or timestamps, so those
      // fields stay absent rather than being filled with zero values that
      // serialise as a real date.
      conversations.push({
        id: sess.id,
        name: sess.name ?? "",
        status: sess.status,
        events_count: sess.events ?? 0,
        protected: sess.protected ?? false,
        attached: sess.attached ?? false,
        age_seconds: sess.age_seconds,
      });
    }

    const [data, pagination] = paginate(conversations, p);
    return { data, pagination }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "createConversation", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.CreateConversationRequestObject,
): Promise<apigen.CreateConversationResponseObject> {
  if (request.body == null) {
    return errorBody("invalid_request", "request body is required", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const role = request.body.role ?? "";
    let id: string, roleOut: string, instanceName: string;
    try {
      [id, roleOut, instanceName] = await cl.newConversationWithRole(
        derefBool(request.body.interactive),
        role,
      );
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }

    return { id, role: roleOut, instance_name: instanceName, created_at: new Date() }; // 201
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "getConversation", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetConversationRequestObject,
): Promise<apigen.GetConversationResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing conversation id", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let ctxJSON: string;
    try {
      ctxJSON = await cl.context(request.id);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "conversation not found", { id: request.id }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }

    // The context carries no name; the session roster does. A roster that
    // cannot be read leaves the name out rather than failing the page.
    let name: string | undefined;
    try {
      const sessions = await cl.listSessions();
      for (const sess of sessions) {
        if (sess.id === request.id) {
          name = nonEmpty(sess.name ?? "");
        }
      }
    } catch {
      // a roster that cannot be read leaves the name out
    }
    // The plan mode is a loaded session's, which the daemon's status lists.
    let planMode: string | undefined;
    try {
      const info = await cl.status();
      for (const a of info.agents) {
        if (a.id === request.id && (a.plan_mode ?? "") !== "") {
          planMode = a.plan_mode;
        }
      }
    } catch {
      // a status that cannot be read leaves the plan mode out
    }

    return { id: request.id, name, plan_mode: planMode, context: decodeContext(ctxJSON) }; // 200
  } finally {
    cl.close();
  }
});

// setPlanMode changes a loaded session's plan mode for that session only.
patchClass(() => Server, "setPlanMode", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.SetPlanModeRequestObject,
): Promise<apigen.SetPlanModeResponseObject> {
  if (request.id === "" || request.body == null) {
    return errorBody("invalid_request", "missing conversation id or mode", null); // 400
  }
  const mode = request.body.mode as string;
  switch (mode) {
    case "off":
    case "plan-only":
    case "always":
      break;
    default:
      return errorBody(
        "invalid_request",
        `plan mode ${JSON.stringify(mode)} is not off, plan-only or always`,
        null,
      ); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    try {
      await cl.setPlanMode(request.id, mode);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "conversation not loaded", { id: request.id }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return { id: request.id, plan_mode: mode }; // 200
  } finally {
    cl.close();
  }
});

// renameConversation gives a conversation a display name. The daemon checks
// the name, so its refusal is the 400's message.
patchClass(() => Server, "renameConversation", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.RenameConversationRequestObject,
): Promise<apigen.RenameConversationResponseObject> {
  if (request.id === "" || request.body == null) {
    return errorBody("invalid_request", "missing conversation id or name", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let name: string;
    try {
      name = await cl.renameSession(request.id, request.body.name);
    } catch (err) {
      const msg = (err as Error).message;
      if (errNotFound(err)) {
        return errorBody("not_found", "conversation not found", { id: request.id }); // 404
      } else if (msg.startsWith("daemon: ")) {
        return errorBody("invalid_request", msg.slice("daemon: ".length), null); // 400
      }
      return errorBody("server_error", msg, null); // 500
    }
    return { id: request.id, name }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "deleteConversation", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.DeleteConversationRequestObject,
): Promise<apigen.DeleteConversationResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing conversation id", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let msg: string;
    try {
      msg = await cl.deleteSession(request.id);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "conversation not found", { id: request.id }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }

    return { id: request.id, message: msg }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "stopConversation", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.StopConversationRequestObject,
): Promise<apigen.StopConversationResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing conversation id", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let msg: string;
    try {
      msg = await cl.stopSession(request.id, false);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "conversation not found", { id: request.id }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }

    return { id: request.id, message: msg, status: "stopped" }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "sendMessage", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.SendMessageRequestObject,
): Promise<apigen.SendMessageResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing conversation id", null); // 400
  }
  if (request.body == null || request.body.text === "") {
    return errorBody("invalid_request", "message text is required", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let reply: string;
    try {
      reply = await cl.turn(request.id, request.body.text);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "conversation not found", { id: request.id }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }

    return { agent_id: request.id, text: reply, completed_at: new Date() }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "getConversationContext", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetConversationContextRequestObject,
): Promise<apigen.GetConversationContextResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing conversation id", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let ctxJSON: string;
    try {
      ctxJSON = await cl.context(request.id);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "conversation not found", { id: request.id }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }

    return { agent_id: request.id, context: decodeContext(ctxJSON) }; // 200
  } finally {
    cl.close();
  }
});

// streamMessages opens the SSE stream.
//
// The generated response object for an event stream carries an io.Reader and a
// content length, which suits a finite body and not a live stream: the visit
// would buffer and set Content-Length, defeating per-event flushing. The visit
// interface is exported, so sseStream below implements it and writes to the
// ResponseWriter directly, keeping this operation inside the generated routing
// rather than bypassing it.
//
// The daemon accepts the watch before any status is written, so an unknown
// conversation is a 404 rather than a 200 followed by silence.
patchClass(() => Server, "streamMessages", async function (this: Server,
  ctx: AbortSignal | undefined,
  request: apigen.StreamMessagesRequestObject,
): Promise<apigen.StreamMessagesResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing conversation id", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    await cl.watch(request.id);
  } catch (err) {
    cl.close();
    if (errNotFound(err)) {
      return errorBody("not_found", "conversation not found", { id: request.id }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  }
  // Closed by the stream once the client disconnects, not here: the
  // connection has to outlive this function.
  return new sseStream(request.id, cl, toSignal(ctx), sseKeepaliveMs);
});

// sseKeepaliveMs is how often an idle stream writes an SSE comment, in
// milliseconds (Go: 15 * time.Second). A session can sit between turns for
// minutes, and proxies close a connection that has been silent that long; a
// comment line keeps it open and is ignored by clients.
export const sseKeepaliveMs = 15 * 1000;

// watchFeed is the daemon side of a stream: a watched connection.
export interface watchFeed {
  nextEvent(): Promise<protocol.Msg>;
  close(): void;
}

// streamLoopEvent is one turn of the stream's select: the request context
// done, a keepalive tick, or the next message from the feed.
type streamLoopEvent =
  | { kind: "done" }
  | { kind: "tick" }
  | { kind: "feed"; n: { msg: protocol.Msg; err: Error | null } };

// sseStream writes the event stream for one attached client.
export class sseStream {
  constructor(
    readonly agentID: string,
    readonly events: watchFeed,
    readonly signal: AbortSignal,
    readonly keepaliveMs: number,
  ) {}

  // visitStreamMessagesResponse is the generated VisitStreamMessagesResponse:
  // the router hands the response writer to it in place of the JSON response.
  async visitStreamMessagesResponse(w: ServerResponse): Promise<void> {
    // A write to a response whose client has gone arrives as an 'error'
    // event, not a synchronous throw; Go's mid-stream write failures
    // likewise just end the stream (they return nil), so the error is
    // noted and the loop exits on the next turn.
    let broken = false;
    w.on("error", () => {
      broken = true;
    });
    try {
      // The server's WriteTimeout bounds a whole response, which for a stream
      // would end it after the timeout however live it is. Go lifts the
      // deadline for this response only (http.ResponseController); Node's
      // equivalent is the socket timeout, disabled here — the keepalive below
      // is what detects a dead client.
      try {
        w.setTimeout(0);
      } catch (err) {
        log.debug("event stream: cannot lift write deadline", "err", (err as Error).message);
      }

      w.setHeader("Content-Type", "text/event-stream");
      w.setHeader("Cache-Control", "no-cache");
      w.setHeader("Connection", "keep-alive");
      w.writeHead(200);
      // node:http flushes each chunked write as it happens, so there is
      // nothing to force; a failed flush shows up as the next write's error
      // (broken above).
      const flush = (): void => {};

      writeSSE(w, "connected", {
        message: "stream connected",
        agent_id: this.agentID,
      } satisfies apigen.StreamConnected);
      flush();

      // NextEvent blocks on the socket, so it runs on its own "goroutine";
      // closing the feed (the finally below) is what unblocks it when the
      // client leaves.
      const mailbox = new Channel<streamLoopEvent>();
      let stop!: () => void;
      const stopped = new Promise<void>((resolve) => {
        stop = resolve;
      });
      // A send races the loop stopping: once the loop has gone, a blocked
      // sender must not linger.
      const send = (v: streamLoopEvent): Promise<void> =>
        Promise.race([mailbox.send(v), stopped]).then(() => undefined);
      void (async () => {
        for (;;) {
          let msg: protocol.Msg | null = null;
          let err: Error | null = null;
          try {
            msg = await this.events.nextEvent();
          } catch (e) {
            err = e as Error;
          }
          if (this.signal.aborted) return;
          await send({ kind: "feed", n: { msg: msg as protocol.Msg, err } });
          if (err !== null) return;
        }
      })();

      const interval = setInterval(() => {
        void send({ kind: "tick" });
      }, this.keepaliveMs);
      interval.unref();
      const onAbort = () => {
        void send({ kind: "done" });
      };
      if (this.signal.aborted) onAbort();
      else this.signal.addEventListener("abort", onAbort, { once: true });

      try {
        for (;;) {
          const ev = await mailbox.recv();
          if (ev.done) return;
          const e = ev.value;
          if (e.kind === "done") return;
          if (e.kind === "tick") {
            w.write(": keepalive\n\n");
            if (broken) return;
            flush();
            continue;
          }
          const n = e.n;
          if (n.err !== null) {
            // The daemon ended the watch (it shut down, or the connection
            // failed). Say so rather than leaving the client on a stream
            // that will never speak again.
            writeSSE(
              w,
              "error",
              errorBody("service_unavailable", "daemon closed the stream: " + n.err.message, null),
            );
            flush();
            return;
          }
          const [name, payload, ok] = toStreamEvent(n.msg);
          if (!ok) continue;
          writeSSE(w, name, payload);
          if (broken) return;
          flush();
        }
      } finally {
        clearInterval(interval);
        this.signal.removeEventListener("abort", onAbort);
        stop();
        mailbox.close();
      }
    } finally {
      this.events.close();
    }
  }
}

// writeSSE writes one event. The payload is marshalled rather than
// interpolated: it carries text from the model and the request path.
export function writeSSE(w: NodeJS.WritableStream, event: string, payload: unknown): void {
  const b = JSON.stringify(payload);
  w.write(`event: ${event}\ndata: ${b}\n\n`);
}

// toStreamEvent maps one daemon message to an SSE event name and payload. A
// progress type the API does not declare is skipped rather than sent under a
// name a client has no schema for.
export function toStreamEvent(m: protocol.Msg): [string, unknown, boolean] {
  let ts = m.ts ?? 0;
  if (ts === 0) {
    ts = Date.now();
  }
  switch (m.type) {
    case protocol.TypeToolStart: {
      const e: apigen.StreamToolStart = { tool_name: m.tool_name ?? "", timestamp: ts };
      if (m.tool_input !== undefined) {
        e.tool_input = m.tool_input; // rawJSON: already parsed, re-embeds as journaled
      }
      return ["tool_start", e, true];
    }
    case protocol.TypeToolEnd:
      return [
        "tool_end",
        { tool_name: m.tool_name ?? "", tool_output: m.tool_output ?? "", timestamp: ts } satisfies apigen.StreamToolEnd,
        true,
      ];
    case protocol.TypeResponseChunk:
      return ["response_chunk", { text: m.text ?? "", timestamp: ts } satisfies apigen.StreamResponseChunk, true];
    case protocol.TypeResponse:
      return [
        "response",
        { agent_id: m.agent_id ?? "", text: m.text ?? "", timestamp: ts } satisfies apigen.StreamResponse,
        true,
      ];
    case protocol.TypeSubAgentStart:
    case protocol.TypeSubAgentEnd:
      return [
        m.type,
        {
          sub_agent_id: m.sub_agent_id ?? "",
          task: nonEmpty(m.text ?? ""),
          role: nonEmpty(m.role ?? ""),
          status: nonEmpty(m.status ?? ""),
          timestamp: ts,
        } satisfies apigen.StreamSubAgent,
        true,
      ];
    case protocol.TypeNotice:
      return ["notice", { text: m.text ?? "", timestamp: ts } satisfies apigen.StreamNotice, true];
    case protocol.TypeThinking:
      return [
        "thinking",
        { llm_call_n: m.llm_call_n ?? 0, think: m.think ?? false, timestamp: ts } satisfies apigen.StreamThinking,
        true,
      ];
    case protocol.TypeThinkingChunk:
      return ["thinking_chunk", { text: m.text ?? "", timestamp: ts } satisfies apigen.StreamThinkingChunk, true];
    case protocol.TypeStage:
      return ["stage", { text: m.text ?? "", timestamp: ts } satisfies apigen.StreamStage, true];
    case protocol.TypePlanStart:
    case protocol.TypePlanEnd:
      return [m.type, { timestamp: ts } satisfies apigen.StreamPlan, true];
    case protocol.TypeContextUpdate:
      return [
        "context_update",
        {
          context_used: m.context_used ?? 0,
          context_budget: m.context_budget ?? 0,
          timestamp: ts,
        } satisfies apigen.StreamContextUpdate,
        true,
      ];
    case protocol.TypeDone:
      return ["done", { agent_id: m.agent_id ?? "", timestamp: ts } satisfies apigen.StreamDone, true];
    case protocol.TypeError:
      return ["error", errorBody("server_error", m.text ?? "", null), true];
  }
  return ["", null, false];
}

// decodeContext parses the daemon's context payload. A payload that will not
// parse is reported in place rather than failing the request: the caller still
// learns the conversation exists, and sees why the breakdown is missing.
export function decodeContext(raw: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log.warn("failed to parse context JSON", "err", (err as Error).message, "raw_length", raw.length);
    return { error: "failed to parse context", raw };
  }
  // Go unmarshals into a map: a JSON object parses, JSON null yields a nil
  // map (which marshals back as null), anything else is an error.
  if (parsed === null) return null;
  if (typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  log.warn("failed to parse context JSON", "err", "not an object", "raw_length", raw.length);
  return { error: "failed to parse context", raw };
}

// ptr is the identity for the optional fields the generator emits: Go's
// pointer marks the field present, TS's `?:` field is present when assigned,
// so ptr(v) just passes v through (and "" / 0 stay on the wire, as a non-nil
// Go pointer does).
export function ptr<T>(v: T): T {
  return v;
}

// ptrIfPositive is ptr(n), or undefined for an n a daemon too old to report
// it sent as zero.
export function ptrIfPositive(n: number): number | undefined {
  if (n <= 0) {
    return undefined;
  }
  return n;
}

// cancelTurn cancels the turn a conversation is running, keeping the session.
patchClass(() => Server, "cancelTurn", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.CancelTurnRequestObject,
): Promise<apigen.CancelTurnResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing conversation id", null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let cancelled: boolean;
    try {
      cancelled = await cl.cancelTurn(request.id);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "conversation not found", { id: request.id }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return { id: request.id, cancelled }; // 200
  } finally {
    cl.close();
  }
});
