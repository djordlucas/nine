import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import type { SessionEvent } from "./events.js";
import "./events.js";

// Port of internal/memory/events_test.go.
describe("session events append and read", () => {
  it("filters by agent and orders by seq", async () => {
    const store = await openTestStore();

    // Interleave two agents to prove reads are filtered and seq-ordered.
    const batch: SessionEvent[] = [
      { agent_id: "a", turn: 1, span_id: "t1", type: "turn_start", payload: { input: "hi" } },
      { agent_id: "b", turn: 1, span_id: "t1", type: "turn_start" },
      { agent_id: "a", turn: 1, span_id: "t1.llm1", parent_span_id: "t1", type: "llm_request", payload: { llm_call_n: 1 } },
      { agent_id: "a", turn: 1, span_id: "t1", type: "turn_end", payload: { result: "done" } },
    ];
    store.sessionEventsAppend(batch);

    // Empty batch is a no-op.
    store.sessionEventsAppend([]);

    const got = store.sessionEventsByAgent("a")!;
    expect(got).toHaveLength(3);

    // seq is monotonic and assigned by the DB.
    expect(got[0]!.seq!).toBeLessThan(got[1]!.seq!);
    expect(got[1]!.seq!).toBeLessThan(got[2]!.seq!);
    expect(got.map((e) => e.type)).toEqual(["turn_start", "llm_request", "turn_end"]);
    // parent_span_id round-trips ("" for roots, set for children).
    expect(got[0]!.parent_span_id ?? "").toBe("");
    expect(got[1]!.parent_span_id).toBe("t1");
    // payload and ts are populated.
    expect(got[0]!.payload).not.toBe("");
    expect(got[0]!.ts!.valueOf()).not.toBe(NaN);
  });
});

describe("session events scrub", () => {
  it("keeps the last N turns per agent", async () => {
    const store = await openTestStore();

    // Agent "a" spans turns 1..5; agent "b" has a single turn that must survive.
    const batch: SessionEvent[] = [];
    for (let turn = 1; turn <= 5; turn++) {
      batch.push({ agent_id: "a", turn, span_id: "t", type: "turn_start" });
      batch.push({ agent_id: "a", turn, span_id: "t", type: "turn_end" });
    }
    batch.push({ agent_id: "b", turn: 1, span_id: "t", type: "turn_start" });
    store.sessionEventsAppend(batch);

    // Keep the last 2 turns per agent → agent a drops turns 1..3 (6 rows).
    expect(store.sessionEventsScrub(2, 0)).toBe(6);

    const got = store.sessionEventsByAgent("a")!;
    expect(got).toHaveLength(4);
    for (const e of got) {
      expect(e.turn!).toBeGreaterThanOrEqual(4);
    }
    // Agent b (below the window) is untouched.
    expect(store.sessionEventsByAgent("b")).toHaveLength(1);
  });

  it("deletes by age", async () => {
    const store = await openTestStore();
    store.sessionEventsAppend([
      { agent_id: "a", turn: 1, span_id: "t", type: "turn_start" },
      { agent_id: "a", turn: 1, span_id: "t", type: "turn_end" },
    ]);

    // A generous age bound deletes nothing (rows were just written).
    expect(store.sessionEventsScrub(0, 24 * 3_600_000)).toBe(0);
    // Timestamps are millisecond-precision (Go used a nanosecond bound), so
    // let the write instant pass and age the rows past a 1ms cutoff.
    await new Promise((r) => setTimeout(r, 5));
    expect(store.sessionEventsScrub(0, 1)).toBe(2);
    expect(store.sessionEventsByAgent("a") ?? []).toHaveLength(0);
  });

  it("is a no-op with both bounds disabled", async () => {
    const store = await openTestStore();
    store.sessionEventsAppend([{ agent_id: "a", turn: 1, span_id: "t", type: "turn_start" }]);

    expect(store.sessionEventsScrub(0, 0)).toBe(0);
    expect(store.sessionEventsByAgent("a")).toHaveLength(1);
  });
});

describe("latest turn result", () => {
  it("returns the most recent turn_end's result, filtered by agent", async () => {
    const store = await openTestStore();

    // No turns yet → empty.
    expect(store.latestTurnResult("a")).toBe("");

    store.sessionEventsAppend([
      { agent_id: "a", turn: 1, span_id: "t1", type: "turn_end", payload: { result: "first answer" } },
      { agent_id: "a", turn: 2, span_id: "t2", type: "llm_request", payload: { llm_call_n: 1 } },
      { agent_id: "a", turn: 2, span_id: "t2", type: "turn_end", payload: { result: "latest answer" } },
      { agent_id: "b", turn: 1, span_id: "t1", type: "turn_end", payload: { result: "other agent" } },
    ]);

    expect(store.latestTurnResult("a")).toBe("latest answer");
    expect(store.latestTurnResult("b")).toBe("other agent");
  });
});
