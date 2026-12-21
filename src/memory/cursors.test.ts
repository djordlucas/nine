import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./events.js";
import "./cursors.js";
import type { SessionEvent } from "./events.js";

function ev(agentID: string, type: string): SessionEvent {
  return { agent_id: agentID, turn: 1, span_id: "t1", type, payload: {} };
}

describe("session events and cursors", () => {
  it("reads forward from a seq and round-trips a cursor", async () => {
    const store = await openTestStore();

    store.sessionEventsAppend([
      ev("a", "turn_start"),
      ev("b", "turn_start"),
      ev("a", "turn_end"),
    ]);

    // From the start, forward across all agents in seq order.
    const all = store.sessionEventsAfter(0, 10)!;
    expect(all).toHaveLength(3);
    expect(all[0]!.seq!).toBeLessThan(all[1]!.seq!);
    expect(all[1]!.seq!).toBeLessThan(all[2]!.seq!);

    // A cursor past the first event yields only later ones; limit is honored.
    const rest = store.sessionEventsAfter(all[0]!.seq!, 1)!;
    expect(rest).toHaveLength(1);
    expect(rest[0]!.seq).toBe(all[1]!.seq);

    // Cursor round-trips; unknown subscriber reads 0.
    expect(store.eventCursorGet("sub-x")).toBe(0);
    store.eventCursorSet("sub-x", all[2]!.seq!);
    expect(store.eventCursorGet("sub-x")).toBe(all[2]!.seq);
    // Upsert updates in place.
    store.eventCursorSet("sub-x", all[2]!.seq! + 5);
    expect(store.eventCursorGet("sub-x")).toBe(all[2]!.seq! + 5);
  });
});
