import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./hitl.js";

// Port of internal/memory/hitl_test.go.
describe("human request create and get pending", () => {
  it("round-trips a pending request with options and expiry", async () => {
    const store = await openTestStore();

    const exp = new Date(Date.now() + 60_000);
    store.humanRequestCreate("req-1", "agent-1", "Proceed?", ["yes", "no"], exp);

    const got = store.humanRequestGetPending("agent-1");
    expect(got).not.toBeNull();
    expect(got!.id).toBe("req-1");
    expect(got!.question).toBe("Proceed?");
    expect(got!.status).toBe("pending");
    expect(got!.options).toHaveLength(2);
    expect(got!.options![0]).toBe("yes");
    expect(got!.expires_at.valueOf()).not.toBe(NaN);
  });

  it("returns null when nothing is pending", async () => {
    const store = await openTestStore();
    expect(store.humanRequestGetPending("nobody")).toBeNull();
  });

  it("drops answered rows from the pending view", async () => {
    const store = await openTestStore();
    store.humanRequestCreate("req-1", "agent-1", "Q?", null, new Date(Date.now() + 60_000));

    store.humanRequestAnswer("req-1", "go ahead");
    expect(store.humanRequestGetPending("agent-1")).toBeNull();
  });

  it("expires only stale rows", async () => {
    const store = await openTestStore();
    store.humanRequestCreate("old", "agent-1", "Q?", null, new Date(Date.now() - 60_000));
    store.humanRequestCreate("fresh", "agent-2", "Q?", null, new Date(Date.now() + 60_000));

    store.humanRequestExpireStale(new Date());
    expect(store.humanRequestGetPending("agent-1")).toBeNull();
    expect(store.humanRequestGetPending("agent-2")).not.toBeNull();
  });
});

describe("interactive session", () => {
  it("adds idempotently and reports existence", async () => {
    const store = await openTestStore();

    expect(store.interactiveSessionExists("a")).toBe(false);
    store.interactiveSessionAdd("a");
    store.interactiveSessionAdd("a"); // idempotent
    expect(store.interactiveSessionExists("a")).toBe(true);
  });
});
