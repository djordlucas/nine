import { describe, expect, it } from "vitest";
import { newTextMsg } from "../protocol/messages.js";
import { StatusJournalReset, TypeJournalFollow, TypeListHumanRequests, type Msg } from "../protocol/types.js";
import { maxEventPayload } from "./handlers_events.js";
import { apiServerAt, doReq, errReply, scriptedDaemon, textReply } from "./helpers.test.js";

// Port of internal/api/handlers_events_test.go.

// sseBlock is one block of an event stream: what an EventSource parses
// between blank lines.
interface sseBlock {
  id: string;
  event: string;
  data: string;
}

// readSSE reads n blocks from GET url, then hangs up.
async function readSSE(url: string, headers: Record<string, string>, n: number): Promise<sseBlock[]> {
  const resp = await fetch(url, { headers });
  expect(resp.status).toBe(200);
  expect(resp.headers.get("content-type")).toBe("text/event-stream");

  const out: sseBlock[] = [];
  let cur: sseBlock = { id: "", event: "", data: "" };
  const reader = resp.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (out.length < n) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line === "") {
        if (cur.id !== "" || cur.event !== "" || cur.data !== "") out.push(cur);
        cur = { id: "", event: "", data: "" };
        if (out.length >= n) break;
      } else if (line.startsWith(":")) {
        // comment
      } else if (line.startsWith("id: ")) {
        cur.id = line.slice(4);
      } else if (line.startsWith("event: ")) {
        cur.event = line.slice(7);
      } else if (line.startsWith("data: ")) {
        cur.data = line.slice(6);
      }
    }
  }
  await reader.cancel();
  expect(out.length, JSON.stringify(out)).toBe(n);
  return out;
}

function journalMsg(evs: unknown[]): Msg {
  return newTextMsg(TypeJournalFollow, JSON.stringify(evs));
}

describe("the events stream", () => {
  const ts = "2026-10-13T12:00:00Z";
  const big = `{"system":"${"x".repeat(maxEventPayload)}"}`;
  let asked: Msg[] = [];
  let sock: string;

  async function eventsURL(): Promise<string> {
    return apiServerAt(sock, { rate_limit: { enabled: false, requests_per_minute: 60, burst_size: 10, excluded_paths: null } });
  }

  it("streams everything, payloads capped", async () => {
    asked = [];
    sock = scriptedDaemon((m) => {
      if (m.type !== TypeJournalFollow) {
        return errReply(`unexpected ${m.type}`);
      }
      asked.push(m);
      const start = m.after === 0 || m.after === undefined ? 5 : m.after;
      return [
        { type: TypeJournalFollow, after: start } as Msg,
        journalMsg([
          { seq: 6, agent_id: "a", turn: 1, span_id: "t1", type: "turn_start", ts: ts, payload: { input: "hi" } },
          { seq: 7, agent_id: "a", turn: 1, span_id: "l1", parent_span_id: "t1", type: "llm_request", ts: ts, payload: JSON.parse(big) },
          { seq: 8, agent_id: "g1", type: "goal_created", span_id: "state", ts: ts, payload: { id: "g1" } },
        ]),
        journalMsg([{ seq: 9, agent_id: "b", turn: 2, type: "tool_end", ts: ts }]),
      ];
    });
    const base = await eventsURL();

    const got = await readSSE(`${base}/api/v1/events?tail=20`, {}, 5);
    expect(got[0]!.event).toBe("connected");
    expect(got[0]!.id).toBe("5");
    expect(got[0]!.data).toBe(`{"seq":5}`);
    for (const [i, want] of ["6", "7", "8", "9"].entries()) {
      expect(got[i + 1]!.event, `block ${i + 1}`).toBe("journal");
      expect(got[i + 1]!.id).toBe(want);
    }
    const first = JSON.parse(got[1]!.data) as { agent_id: string; turn: number; type: string; timestamp: string; payload: unknown };
    expect(first.agent_id).toBe("a");
    expect(first.turn).toBe(1);
    expect(first.type).toBe("turn_start");
    expect(new Date(first.timestamp).toISOString()).toBe(new Date(ts).toISOString());
    expect(first.payload).toEqual({ input: "hi" });
    expect(got[2]!.data).toContain(`"bytes":`);
    expect(got[2]!.data).toContain(`"omitted":true`);
    const m = asked[asked.length - 1]!;
    expect(m.after ?? 0).toBe(0);
    expect(m.limit).toBe(20);
  });

  it("filters and resumes from Last-Event-ID", async () => {
    asked = [];
    sock = scriptedDaemon((m) => {
      if (m.type !== TypeJournalFollow) {
        return errReply(`unexpected ${m.type}`);
      }
      asked.push(m);
      const start = m.after === 0 || m.after === undefined ? 5 : m.after;
      return [
        { type: TypeJournalFollow, after: start } as Msg,
        journalMsg([
          { seq: 6, agent_id: "a", turn: 1, span_id: "t1", type: "turn_start", ts: ts, payload: { input: "hi" } },
          { seq: 7, agent_id: "a", turn: 1, span_id: "l1", parent_span_id: "t1", type: "llm_request", ts: ts, payload: JSON.parse(big) },
          { seq: 8, agent_id: "g1", type: "goal_created", span_id: "state", ts: ts, payload: { id: "g1" } },
        ]),
        journalMsg([{ seq: 9, agent_id: "b", turn: 2, type: "tool_end", ts: ts }]),
      ];
    });
    const base = await eventsURL();

    const got = await readSSE(`${base}/api/v1/events?type=goal_*&agent=g1&after=2`, { "Last-Event-Id": "5" }, 3);
    expect(got[0]!.event).toBe("connected");
    expect(got[0]!.id).toBe("5");
    expect(got[1]!.event).toBe("journal");
    expect(got[1]!.id).toBe("8");
    // The filtered-out tool_end still moves the client's position.
    expect(got[2]).toEqual({ id: "9", event: "", data: "" });
    const m = asked[asked.length - 1]!;
    expect(m.after).toBe(5);
  });

  it("serves exact types", async () => {
    asked = [];
    sock = scriptedDaemon((m) => {
      if (m.type !== TypeJournalFollow) {
        return errReply(`unexpected ${m.type}`);
      }
      asked.push(m);
      const start = m.after === 0 || m.after === undefined ? 5 : m.after;
      return [
        { type: TypeJournalFollow, after: start } as Msg,
        journalMsg([
          { seq: 6, agent_id: "a", turn: 1, span_id: "t1", type: "turn_start", ts: ts, payload: { input: "hi" } },
          { seq: 8, agent_id: "g1", type: "goal_created", span_id: "state", ts: ts, payload: { id: "g1" } },
        ]),
        journalMsg([{ seq: 9, agent_id: "b", turn: 2, type: "tool_end", ts: ts }]),
      ];
    });
    const base = await eventsURL();

    const got = await readSSE(`${base}/api/v1/events?type=tool_end&type=turn_start`, {}, 3);
    expect(got[1]!.id).toBe("6");
    expect(got[2]!.id).toBe("8");
    expect(got[2]!.event).toBe("");
  });
});

describe("the events stream reset", () => {
  it("reports the reset position", async () => {
    const sock = scriptedDaemon(() => [{ type: TypeJournalFollow, after: 40, status: StatusJournalReset } as Msg]);
    const base = await apiServerAt(sock);

    const got = await readSSE(`${base}/api/v1/events?after=3`, {}, 2);
    expect(got[0]!.event).toBe("connected");
    expect(got[1]!.event).toBe("reset");
    expect(got[1]!.id).toBe("40");
    expect(got[1]!.data).toBe(`{"seq":40}`);
  });

  it("rejects bad positions", async () => {
    const sock = scriptedDaemon(() => errReply("not reached"));
    const base = await apiServerAt(sock, { rate_limit: { enabled: false, requests_per_minute: 60, burst_size: 10, excluded_paths: null } });

    const cases: Array<[string, string, string]> = [
      ["Last-Event-ID not a seq", "", "abc"],
      ["negative Last-Event-ID", "", "-1"],
      ["tail too large", "?tail=5000", ""],
    ];
    for (const [name, query, lastEventID] of cases) {
      const headers: Record<string, string> = {};
      if (lastEventID !== "") headers["Last-Event-ID"] = lastEventID;
      const w = await doReq(base, "GET", `/api/v1/events${query}`, undefined, headers);
      expect(w.status, name).toBe(400);
    }
  });
});

describe("list questions", () => {
  it("maps the pending questions with their options and expiry", async () => {
    const exp = "2026-10-13T13:00:00Z";
    const sock = scriptedDaemon((m) => {
      if (m.type !== TypeListHumanRequests) {
        return errReply("unexpected");
      }
      return textReply(TypeListHumanRequests, [
        { id: "q1", agent_id: "conv1", question: "Ship it?", options: ["yes", "no"], created_at: "2026-10-13T12:00:00Z", expires_at: exp },
        { id: "q2", agent_id: "conv2", question: "Why?", created_at: "2026-10-13T12:01:00Z", expires_at: exp },
      ]);
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "GET", "/api/v1/questions");
    expect(w.status).toBe(200);
    const got = w.json() as { data: Array<{ id: string; agent_id: string; question: string; options: string[] | null; expires_at: string }> };
    expect(got.data).toHaveLength(2);
    expect(got.data[0]!.agent_id).toBe("conv1");
    expect(got.data[0]!.options).toHaveLength(2);
    expect(got.data[1]!.options ?? null).toBeNull();
    expect(new Date(got.data[0]!.expires_at!).toISOString()).toBe(new Date(exp).toISOString());
  });
});
