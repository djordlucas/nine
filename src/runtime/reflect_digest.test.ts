import { describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { SessionEvent } from "../memory/events.js";
import type { Store } from "../memory/db.js";
import { liveProc } from "./process_live.js";
import { StandingRunner } from "./standing_tools.js";
import "./index.js";

// Port of internal/runtime/reflect_digest_test.go.

function journal(store: Store, agentID: string, typ: string, payload: Record<string, unknown>): void {
  store.sessionEventsAppend([{ agent_id: agentID, turn: 1, span_id: "s", type: typ, payload: JSON.stringify(payload) } as SessionEvent]);
}

// The digest names what other sessions did since the cursor — their turns and
// tokens, failures, repeated-call stops and process changes — leaves out the
// reflecting session's own events, and is empty when nothing else happened.
describe("activityDigest", () => {
  it("summarizes other sessions since the cursor", async () => {
    const store = await openTestStore();
    const r = new StandingRunner(store, 0, 1);
    store.goalCreate("g1", "Keep up with Canadian news", "", "operator");
    const start = store.lastEventSeq("g1");

    journal(store, "self-reflection", "turn_end", { result: "reflected" });
    let [d, , err] = r.activityDigest("self-reflection", start);
    expect(err).toBeNull();
    expect(d).toBe("");

    journal(store, "g1", "llm_response", { input_tokens: 40000, output_tokens: 100 });
    journal(store, "g1", "turn_end", { error: "llm: mistral: HTTP 429" });
    journal(store, "g1", "turn_end", { result: "Stopped this turn: goal_get was called 5 times with the same arguments and kept returning the same result." });
    journal(store, "g1", "tool_end", { name: "web_page_read", err: "timeout" });
    journal(store, "goal:g1", "process_paused", { by: "budget" });

    [d, , err] = r.activityDigest("self-reflection", start);
    expect(err).toBeNull();
    for (const want of [
      `goal "Keep up with Canadian news" (g1): 2 turns, 40100 tokens`,
      "1x llm: mistral: HTTP 429",
      "web_page_read: 1",
      "goal_get was called 5 times",
      "process_paused goal:g1",
    ]) {
      expect(d, `digest lacks: ${want}`).toContain(want);
    }
    const [, last] = r.activityDigest("self-reflection", start);
    const [d2] = r.activityDigest("self-reflection", last);
    expect(d2).toBe("");
  });
});

// A reflect process's tick with nothing new is skipped and logged; the next
// one, after another session's turn, carries the digest.
describe("reflectionDigest", () => {
  it("skips a quiet tick and carries the next digest", async () => {
    const store = await openTestStore();
    const r = new StandingRunner(store, 0, 1);
    journal(store, "self-reflection", "turn_end", { result: "reflected" });
    const lp = new liveProc({ id: "self-reflection", tool: "reflect", session_id: "self-reflection" } as never);

    const [quiet, ok] = await r.reflectionDigest(lp);
    expect(ok).toBe(false);
    const e = r.log.recent("self-reflection", 1);
    expect(e.length).toBe(1);
    expect(e[0]!.outcome).toBe("skipped");
    journal(store, "c1", "turn_end", { result: "hi" });
    const [d, ok2] = await r.reflectionDigest(lp);
    expect(ok2).toBe(true);
    expect(d).toContain("c1: 1 turns");
  });
});
