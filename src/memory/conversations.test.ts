import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./conversations.js";

function enc(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

// Port of internal/memory/conversations_test.go.
describe("conversation checkpoint", () => {
  it("round-trips a checkpoint and reports missing ones", async () => {
    const store = await openTestStore();

    // Missing conversation checkpoint: found=false, distinguishable from error.
    const [, found0] = store.conversationLoad("nope");
    expect(found0).toBe(false);

    const blob = enc(`{"history":[{"role":"user"}],"scratchpad":[],"queued_messages":[]}`);
    store.conversationSave("c1", blob);

    const [got, found] = store.conversationLoad("c1");
    expect(found).toBe(true);
    // Compare as JSON (storage may re-serialize).
    expect(JSON.parse(Buffer.from(got!).toString())).toEqual(JSON.parse(Buffer.from(blob).toString()));
  });
});

describe("conversation create, status and name", () => {
  it("creates idempotently, sets status and saves a name", async () => {
    const store = await openTestStore();

    store.conversationCreate("c2");
    // Create is idempotent (ON CONFLICT DO NOTHING).
    store.conversationCreate("c2");

    store.conversationSetStatus("c2", "archived");
    const c = store.conversationGet("c2")!;
    expect(c).not.toBeNull();
    expect(c.status).toBe("archived");

    // Name save/load; missing name → empty string.
    expect(store.conversationNameLoad("c2")).toBe("");
    store.conversationNameSave("c2", "Repo triage");
    expect(store.conversationNameLoad("c2")).toBe("Repo triage");
  });
});

describe("queued messages", () => {
  it("starts empty with zero counts", async () => {
    const store = await openTestStore();
    store.conversationCreate("q1");

    expect(store.getQueuedMessages("q1") ?? []).toHaveLength(0);
    expect(store.queuedMessagesCount("q1")).toBe(0);
    expect(store.unconsumedMessagesCount("q1")).toBe(0);
  });

  it("queues on a non-existent conversation, creating the row", async () => {
    const store = await openTestStore();
    await store.queueMessage("q2", "hello");

    const msgs = store.getQueuedMessages("q2")!;
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.text).toBe("hello");
    expect(msgs[0]!.consumed).toBe(false);

    await store.queueMessage("q2", "world");
    const msgs2 = store.getQueuedMessages("q2")!;
    expect(msgs2).toHaveLength(2);
    expect(msgs2[1]!.text).toBe("world");
    expect(store.queuedMessagesCount("q2")).toBe(2);
  });

  it("marks one message consumed by index", async () => {
    const store = await openTestStore();
    await store.queueMessage("q3", "first");
    await store.queueMessage("q3", "second");

    expect(await store.markConsumed(undefined, "q3", 0)).toBe("first");
    const msgs = store.getQueuedMessages("q3")!;
    expect(msgs[0]!.consumed).toBe(true);
    expect(msgs[1]!.consumed).toBe(false);
    expect(store.unconsumedMessagesCount("q3")).toBe(1);
  });

  it("rejects out-of-range indices", async () => {
    const store = await openTestStore();
    await store.queueMessage("q4", "only");

    await expect(store.markConsumed(undefined, "q4", -1)).rejects.toThrow();
    await expect(store.markConsumed(undefined, "q4", 5)).rejects.toThrow();
  });

  it("marks all consumed once", async () => {
    const store = await openTestStore();
    await store.queueMessage("q5", "a");
    await store.queueMessage("q5", "b");
    await store.queueMessage("q5", "c");

    const texts = (await store.markAllConsumed(undefined, "q5"))!;
    expect(texts).toEqual(["a", "b", "c"]);
    expect(store.unconsumedMessagesCount("q5")).toBe(0);

    // On an already-consumed queue it returns nothing.
    expect((await store.markAllConsumed(undefined, "q5")) ?? []).toHaveLength(0);
  });

  it("preserves queued messages when the checkpoint omits them", async () => {
    const store = await openTestStore();
    await store.queueMessage("q6", "preserved");
    // A checkpoint save that does NOT include queued_messages (the normal
    // case — loop.SaveState omits it).
    store.conversationSave("q6", enc(`{"history":[{"Role":"user","Text":"hi"}],"scratchpad":[]}`));

    const msgs = store.getQueuedMessages("q6")!;
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.text).toBe("preserved");
  });

  it("overwrites queued messages when the checkpoint includes them", async () => {
    const store = await openTestStore();
    await store.queueMessage("q7", "original");
    store.conversationSave("q7", enc(`{"history":[],"scratchpad":[],"queued_messages":[{"text":"replacement","consumed":false}]}`));

    const msgs = store.getQueuedMessages("q7")!;
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.text).toBe("replacement");
  });
});
