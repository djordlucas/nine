import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  newDoneMsg,
  newHumanInputRequiredMsg,
  newNoticeMsg,
  newResponseMsg,
  newTextMsg,
  newToolStartMsg,
} from "../protocol/messages.js";
import { StatusQueued, TypeHumanInputAnswer, TypeTurnCancel, TypeUserTurn, TypeWatch, type Msg } from "../protocol/types.js";
import { Server, type Config } from "./server.js";
import { errorBody } from "./strict.js";
import { wsAcceptOptions, wsEncode } from "./websocket.js";
import { apiServerAt, baseConfig, errReply, scriptedDaemon, startTestServer, textReply } from "./helpers.test.js";

// Port of internal/api/websocket_test.go.

// wsDaemon scripts the daemon behind a WebSocket: the watch connection gets
// events, and each user_turn is answered by its text — "busy" is queued,
// "nope" is refused, anything else completes. It records what it was sent.
function makeWsDaemon() {
  const seen: Msg[] = [];
  const reply = (m: Msg): Msg[] => {
    seen.push(m);
    switch (m.type) {
      case TypeWatch:
        if (m.agent_id !== "abc") {
          return errReply(`conversation ${m.agent_id} not found`);
        }
        return [
          { type: TypeWatch, agent_id: "abc" } as Msg,
          newToolStartMsg("abc", "fetch", "", "", { url: "https://x" }),
          newHumanInputRequiredMsg("abc", "req-1", "Proceed?", ["yes", "no"], 60, ""),
          newResponseMsg("abc", "hello"),
          newDoneMsg("abc"),
        ];
      case TypeUserTurn:
        switch (m.text) {
          case "busy": {
            const n = newNoticeMsg("abc", "Your message has been queued.");
            n.status = StatusQueued;
            return [n];
          }
          case "nope":
            return errReply("conversation abc not found; use new_conversation first");
          default:
            return [newResponseMsg("abc", "ok"), newDoneMsg("abc")];
        }
      case TypeHumanInputAnswer:
        if (m.request_id === "stale") {
          return errReply("pending question stale not found: it was answered, timed out, or never asked");
        }
        return [{ type: TypeHumanInputAnswer, text: "answered" } as Msg];
      case TypeTurnCancel:
        return [newTextMsg(TypeTurnCancel, "cancelled")];
      default:
        return errReply(`unexpected ${m.type}`);
    }
  };
  return {
    sock: scriptedDaemon(reply),
    received: (t: string) => seen.filter((m) => m.type === t),
  };
}

// msgQueue collects every message from the moment the socket is created:
// the daemon's whole watch burst can arrive in one tick after "open", before
// any once("message") listener a test attaches afterwards would exist to see
// it. Reading drains the queue first, then waits.
function msgQueue(ws: WebSocket): Array<Record<string, unknown>> {
  const q: Array<Record<string, unknown>> = [];
  ws.on("message", (data) => {
    try {
      q.push(JSON.parse(data.toString()) as Record<string, unknown>);
    } catch {
      // not JSON: pushed as-is is useless; the type assertions below fail
      q.push({ type: "invalid" });
    }
  });
  ws.on("close", (code, reason) => q.push({ type: "__closed__", code, reason: reason.toString() }));
  return q;
}

// readUntil reads queued messages until one of the given type arrives.
async function readUntil(q: Array<Record<string, unknown>>, typ: string): Promise<Array<Record<string, unknown>>> {
  const got: Array<Record<string, unknown>> = [];
  for (;;) {
    while (q.length > 0) {
      const m = q.shift()!;
      if (m["type"] === "__closed__") throw new Error(`closed: ${m["code"]} ${m["reason"]}`);
      got.push(m);
      if (m["type"] === typ) return got;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

// withTimeout bounds a readUntil from above so a missing event fails fast.
async function readUntilBounded(q: Array<Record<string, unknown>>, typ: string, ms = 8000): Promise<Array<Record<string, unknown>>> {
  return Promise.race([
    readUntil(q, typ),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`waiting for ${typ}`)), ms),
    ),
  ]);
}

function writeJSON(ws: WebSocket, v: unknown): void {
  ws.send(JSON.stringify(v));
}

function wsURL(base: string, id: string): string {
  return `ws${base.slice("http".length)}/ws/v1/conversations/${id}/messages`;
}

describe("websocket", () => {
  it("answers 404 for an unknown conversation before upgrading", async () => {
    const d = makeWsDaemon();
    const base = await apiServerAt(d.sock);
    const ws = new WebSocket(wsURL(base, "nope"));
    const outcome = await new Promise<{ code?: number }>((resolve) => {
      ws.on("unexpected-response", (_req, res) => resolve({ code: res.statusCode ?? 0 }));
      ws.on("error", () => resolve({}));
    });
    expect(outcome.code).toBe(404);
  });

  it("relays events and accepts turns", async () => {
    const d = makeWsDaemon();
    const base = await apiServerAt(d.sock);
    const ws = new WebSocket(wsURL(base, "abc"));
    const q = msgQueue(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });

    // The watch feed, as flat typed objects in the SSE schemas' shape.
    const got = await readUntilBounded(q, "done");
    expect(got.map((m) => m["type"]).join(",")).toBe("connected,tool_start,human_input_required,response,done");
    const ts = got[1]!;
    expect(ts["tool_name"]).toBe("fetch");
    expect((ts["tool_input"] as Record<string, unknown>)["url"]).toBe("https://x");
    const question = got[2]!;
    expect(question["request_id"]).toBe("req-1");
    expect(question["question"]).toBe("Proceed?");

    // Outlive the server's timeouts before talking again (Go sets 500ms
    // deliberately; this port's timeouts are the config default).
    await new Promise((r) => setTimeout(r, 1200));

    // A turn queued behind a running one is reported.
    writeJSON(ws, { type: "user_turn", text: "busy" });
    const queued = await readUntilBounded(q, "queued");
    expect(queued[queued.length - 1]!["text"]).toBe("Your message has been queued.");

    // A refused submission is an error naming why.
    writeJSON(ws, { type: "user_turn", text: "nope" });
    const refused = await readUntilBounded(q, "error");
    expect((refused[refused.length - 1]!["error"] as Record<string, unknown>)["code"]).toBe("not_found");

    // Answering the session's question goes to the daemon on the session's id.
    writeJSON(ws, { type: "human_input_answer", request_id: "req-1", answer: "yes" });
    const answered = await readUntilBounded(q, "human_input_answered");
    expect(answered[answered.length - 1]!["request_id"]).toBe("req-1");
    // An answer to a question that is no longer pending is the client's error.
    writeJSON(ws, { type: "human_input_answer", request_id: "stale", answer: "yes" });
    const stale = await readUntilBounded(q, "error");
    expect((stale[stale.length - 1]!["error"] as Record<string, unknown>)["code"]).toBe("not_found");
    const answers = d.received(TypeHumanInputAnswer);
    expect(answers).toHaveLength(2);
    expect(answers[0]!.agent_id).toBe("abc");
    expect(answers[0]!.request_id).toBe("req-1");
    expect(answers[0]!.answer).toBe("yes");

    // cancel cancels the conversation's running turn and says whether there was one.
    writeJSON(ws, { type: "cancel" });
    const cancelled = await readUntilBounded(q, "cancel");
    expect(cancelled[cancelled.length - 1]!["cancelled"]).toBe(true);
    const cancels = d.received(TypeTurnCancel);
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.agent_id).toBe("abc");

    // Malformed input is answered, not fatal.
    for (const bad of [`{"type":"user_turn","text":"  "}`, `{"type":"dance"}`, `not json`]) {
      ws.send(bad);
      const e = await readUntilBounded(q, "error");
      expect((e[e.length - 1]!["error"] as Record<string, unknown>)["code"], bad).toBe("invalid_request");
    }

    const turns = d.received(TypeUserTurn);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.agent_id).toBe("abc");

    ws.close();
  });
});

// Origin checking follows the CORS configuration: a browser origin outside it
// is refused, and the wildcard default skips the check.
describe("websocket origin follows CORS", () => {
  it("derives accept options from the config", () => {
    const s = new Server({
      apiConfig: baseConfig({ cors_origins: ["https://app.example.com"] }),
      socketPath: "/nonexistent",
      version: "test",
      startTime: new Date(),
      webUI: "v2",
    } as Config);
    const opts = wsAcceptOptions(s);
    expect(opts.insecureSkipVerify).toBe(false);
    expect(opts.originPatterns).toEqual(["app.example.com"]);

    const wildcard = new Server({
      apiConfig: baseConfig({ cors_origins: null }),
      socketPath: "/nonexistent",
      version: "test",
      startTime: new Date(),
      webUI: "v2",
    } as Config);
    expect(wsAcceptOptions(wildcard).insecureSkipVerify).toBe(true);
  });
});

describe("wsEncode", () => {
  it("flattens the payload with a type", () => {
    const b = wsEncode("error", errorBody("not_found", "gone", null));
    const m = JSON.parse(b.toString()) as Record<string, unknown>;
    expect(m["type"]).toBe("error");
    expect((m["error"] as Record<string, unknown>)["code"]).toBe("not_found");
  });
});
