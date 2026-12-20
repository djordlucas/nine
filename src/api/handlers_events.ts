// Ported from internal/api/handlers_events.go.
//
// The daemon-wide event stream (spec/contracts/api.md API-HTTP-9): the
// journal, followed through the daemon (API-A-1 keeps this process out of the
// store), as Server-Sent Events whose ids are journal seqs.
import { Buffer } from "node:buffer";
import type { ServerResponse } from "node:http";

import * as apigen from "./apigen/api.gen.js";
import * as protocol from "../protocol/index.js";
import { Channel } from "../util/channel.js";
import { log } from "../util/logger.js";
import { Server } from "./server.js";
import { errorBody } from "./strict.js";
import { sseKeepaliveMs, writeSSE } from "./handlers_conversations.js";
import { nonEmpty } from "./handlers_journal.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    streamEvents(ctx: AbortSignal | undefined, request: apigen.StreamEventsRequestObject): Promise<apigen.StreamEventsResponseObject>;
    listQuestions(ctx: AbortSignal | undefined, request: apigen.ListQuestionsRequestObject): Promise<apigen.ListQuestionsResponseObject>;
  }
}

// maxEventPayload is the largest payload the stream sends as journaled. An
// llm_request carries the whole context window; a phone following the journal
// should not, and the conversation's trace has it in full.
export const maxEventPayload = 16 << 10;

// maxEventTail mirrors the daemon's bound on a new follower's backlog.
export const maxEventTail = 1000;

patchClass(() => Server, "streamEvents", async function (this: Server,
  ctx: AbortSignal | undefined,
  request: apigen.StreamEventsRequestObject,
): Promise<apigen.StreamEventsResponseObject> {
  const p = request.params;
  let after = 0;
  const lastEventID = p["Last-Event-ID"];
  if (lastEventID !== undefined && lastEventID.trim() !== "") {
    // strconv.ParseInt(s, 10, 64): a strict integer parse, no trailing junk.
    const t = lastEventID.trim();
    const n = /^[+-]?\d+$/.test(t) ? Number(t) : NaN;
    if (!Number.isSafeInteger(n) || n < 0) {
      return errorBody("invalid_request", "Last-Event-ID must be a journal seq", null); // 400
    }
    after = n;
  } else if (p.after !== undefined) {
    if (p.after < 0) {
      return errorBody("invalid_request", "after must not be negative", null); // 400
    }
    after = p.after;
  }
  let tail = 0;
  if (p.tail !== undefined) {
    if (p.tail < 0 || p.tail > maxEventTail) {
      return errorBody("invalid_request", `tail must be between 0 and ${maxEventTail}`, null); // 400
    }
    tail = p.tail;
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  let start: number;
  let reset: boolean;
  try {
    [start, reset] = await cl.followJournal(after, tail);
  } catch (err) {
    cl.close();
    return errorBody("server_error", (err as Error).message, null); // 500
  }
  // Closed by the stream once the client disconnects, as for a
  // conversation's stream.
  return new eventsStream(
    cl,
    toSignal(ctx),
    start,
    reset,
    newEventFilter(listParam(p.type), listParam(p.agent)),
    sseKeepaliveMs,
  );
});

// toSignal normalizes the ctx the strict adapter passes — an AbortSignal per
// the handler signatures, but server.ts's Context at runtime, which exposes
// the signal as `.signal` — to an AbortSignal.
function toSignal(ctx: AbortSignal | undefined): AbortSignal {
  if (ctx instanceof AbortSignal) return ctx;
  const s = (ctx as unknown as { signal?: AbortSignal } | undefined)?.signal;
  return s ?? new AbortController().signal;
}

export function listParam(p?: string[]): string[] | undefined {
  return p;
}

// journalFeed is the daemon side of the stream: a followed connection.
export interface journalFeed {
  nextJournal(): Promise<protocol.JournalEvent[]>;
  close(): void;
}

// eventFilter keeps the events a client asked for. An empty list keeps all.
export class eventFilter {
  types?: Set<string>;
  prefixes?: string[];
  agents?: Set<string>;

  keeps(e: protocol.JournalEvent): boolean {
    if (this.agents !== undefined && !this.agents.has(e.agent_id)) {
      return false;
    }
    if (this.types === undefined && this.prefixes === undefined) {
      return true;
    }
    if (this.types?.has(e.type)) {
      return true;
    }
    for (const prefix of this.prefixes ?? []) {
      if (e.type.startsWith(prefix)) {
        return true;
      }
    }
    return false;
  }
}

export function newEventFilter(types?: string[], agents?: string[]): eventFilter {
  const f = new eventFilter();
  for (const raw of types ?? []) {
    const t = raw.trim();
    if (t === "") {
      continue;
    }
    // A value ending in * matches every type with that prefix.
    if (t.endsWith("*")) {
      (f.prefixes ??= []).push(t.slice(0, -1));
      continue;
    }
    (f.types ??= new Set()).add(t);
  }
  for (const raw of agents ?? []) {
    const a = raw.trim();
    if (a === "") {
      continue;
    }
    (f.agents ??= new Set()).add(a);
  }
  return f;
}

// toJournalEvent maps one journal row, capping its payload. The payload is
// already parsed (protocol decodes it), so its "raw" size is the length of
// its JSON re-encoding, and passing it through re-embeds it as journaled.
export function toJournalEvent(e: protocol.JournalEvent): apigen.JournalEvent {
  const out: apigen.JournalEvent = {
    seq: e.seq,
    agent_id: e.agent_id,
    turn: e.turn,
    type: e.type,
    span_id: nonEmpty(e.span_id),
    parent_span_id: nonEmpty(e.parent_span_id ?? ""),
    timestamp: new Date(e.ts),
  };
  const payloadBytes = e.payload === undefined ? 0 : Buffer.byteLength(JSON.stringify(e.payload), "utf8");
  if (payloadBytes > maxEventPayload) {
    out.payload = { omitted: true, bytes: payloadBytes };
  } else if (e.payload !== undefined) {
    out.payload = e.payload;
  }
  return out;
}

// eventsLoopEvent is one turn of the stream's select.
type eventsLoopEvent =
  | { kind: "done" }
  | { kind: "tick" }
  | { kind: "feed"; n: { evs: protocol.JournalEvent[]; err: Error | null } };

// eventsStream writes the journal stream for one client.
export class eventsStream {
  constructor(
    readonly feed: journalFeed,
    readonly signal: AbortSignal,
    readonly start: number,
    readonly reset: boolean,
    readonly filter: eventFilter,
    readonly keepaliveMs: number,
  ) {}

  // visitStreamEventsResponse is the generated VisitStreamEventsResponse: the
  // router hands the response writer to it in place of the JSON response.
  async visitStreamEventsResponse(w: ServerResponse): Promise<void> {
    // As for a conversation's stream: write errors arrive as 'error' events
    // and end the stream (Go returns nil there).
    let broken = false;
    w.on("error", () => {
      broken = true;
    });
    try {
      // As for a conversation's stream: the server's WriteTimeout would end a
      // live stream, so it is lifted for this response (Go:
      // ResponseController.SetWriteDeadline; Node: disable the socket
      // timeout); keepalives find a client that has gone.
      try {
        w.setTimeout(0);
      } catch (err) {
        log.debug("journal stream: cannot lift write deadline", "err", (err as Error).message);
      }
      w.setHeader("Content-Type", "text/event-stream");
      w.setHeader("Cache-Control", "no-cache");
      w.setHeader("Connection", "keep-alive");
      w.writeHead(200);
      // node:http flushes each chunked write as it happens; a failed flush
      // shows up as the next write's error (broken above).
      const flush = (): void => {};

      // Every event carries an id, the handshake included, so a client that
      // drops before the first journal event still resumes from where it began.
      writeSSEEvent(w, this.start, "connected", { seq: this.start } satisfies apigen.EventsConnected);
      if (this.reset) {
        writeSSEEvent(w, this.start, "reset", { seq: this.start } satisfies apigen.EventsReset);
      }
      if (broken) return;
      flush();

      const mailbox = new Channel<eventsLoopEvent>();
      let stop!: () => void;
      const stopped = new Promise<void>((resolve) => {
        stop = resolve;
      });
      const send = (v: eventsLoopEvent): Promise<void> =>
        Promise.race([mailbox.send(v), stopped]).then(() => undefined);
      void (async () => {
        for (;;) {
          let evs: protocol.JournalEvent[] | null = null;
          let err: Error | null = null;
          try {
            evs = await this.feed.nextJournal();
          } catch (e) {
            err = e as Error;
          }
          if (this.signal.aborted) return;
          await send({ kind: "feed", n: { evs: evs as protocol.JournalEvent[], err } });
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
            writeSSE(
              w,
              "error",
              errorBody("service_unavailable", "daemon closed the stream: " + n.err.message, null),
            );
            flush();
            return;
          }
          if (n.evs.length === 0) {
            continue;
          }
          let sent = 0;
          for (const je of n.evs) {
            if (!this.filter.keeps(je)) {
              continue;
            }
            writeSSEEvent(w, je.seq, "journal", toJournalEvent(je));
            sent = je.seq;
          }
          // A batch whose last events were filtered out still moves the
          // client's position: an id with no data sets Last-Event-ID without
          // dispatching an event, so a narrow filter does not make a
          // reconnect replay what it already skipped.
          const last = n.evs[n.evs.length - 1]!.seq;
          if (sent < last) {
            w.write(`id: ${last}\n\n`);
          }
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
      this.feed.close();
    }
  }
}

// writeSSEEvent writes one event with an id.
export function writeSSEEvent(w: NodeJS.WritableStream, id: number, event: string, payload: unknown): void {
  const b = JSON.stringify(payload);
  w.write(`id: ${id}\nevent: ${event}\ndata: ${b}\n\n`);
}

// listQuestions returns the ask_human questions waiting for an answer.
patchClass(() => Server, "listQuestions", async function (this: Server,
  _ctx: AbortSignal | undefined,
  _request: apigen.ListQuestionsRequestObject,
): Promise<apigen.ListQuestionsResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let qs: protocol.PendingQuestion[];
    try {
      qs = await cl.listHumanRequests();
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    const data: apigen.Question[] = qs.map((q) => {
      const out: apigen.Question = {
        id: q.id,
        agent_id: q.agent_id,
        question: q.question,
        created_at: q.created_at,
        expires_at: new Date(q.expires_at),
      };
      if (q.options !== undefined && q.options.length > 0) {
        out.options = q.options;
      }
      return out;
    });
    return { data }; // 200
  } finally {
    cl.close();
  }
});
