import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./related.js";

// Port of internal/memory/related_test.go.
describe("related sessions", () => {
  it("ignores self/empty links, orders by score desc, upserts in place", async () => {
    const store = await openTestStore();

    // Self-links and empty ids are ignored.
    store.relatedSessionAdd("a", "a", 1.0);
    store.relatedSessionAdd("a", "", 1.0);
    expect(store.relatedSessions("a") ?? []).toHaveLength(0);

    // Two links, returned most-similar first.
    store.relatedSessionAdd("a", "b", 0.8);
    store.relatedSessionAdd("a", "c", 0.92);
    const got = store.relatedSessions("a")!;
    expect(got).toHaveLength(2);
    expect(got.map((r) => r.related_agent_id)).toEqual(["c", "b"]);

    // Upsert: re-adding a pair updates the score in place, no duplicate row.
    store.relatedSessionAdd("a", "b", 0.99);
    const after = store.relatedSessions("a")!;
    expect(after).toHaveLength(2);
    expect(after[0]!.related_agent_id).toBe("b");
    expect(after[0]!.score).toBeCloseTo(0.99, 5);
  });
});
