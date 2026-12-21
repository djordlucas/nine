import { describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { TypeHumanInputRequired, type Msg } from "../protocol/types.js";
import { newHITL } from "./hitl.js";

// Port of internal/runtime/hitl_test.go.

async function openHITL(timeoutMs: number): Promise<[ReturnType<typeof newHITL>, Store]> {
  const store = await openTestStore();
  return [newHITL(store, timeoutMs), store];
}

describe("HITL", () => {
  it("ask is answered", async () => {
    const [h] = await openHITL(60_000);

    // Hand emitted messages to the test over a queue so the read
    // synchronizes with the ask's write.
    const emitted: Msg[] = [];
    h.setEmit((_id, msg) => emitted.push(msg));

    const answer = h.ask(undefined, "agent-1", "Proceed?", ["yes", "no"]);

    // Wait for the question to be emitted, then deliver the answer by id.
    const deadline = Date.now() + 2000;
    while (!emitted.some((m) => m.type === TypeHumanInputRequired)) {
      if (Date.now() > deadline) throw new Error("question never emitted");
      await new Promise((r) => setTimeout(r, 5));
    }
    const q = emitted.find((m) => m.type === TypeHumanInputRequired)!;
    expect(q.question).toBe("Proceed?");
    expect(q.options!.length).toBe(2);

    expect(h.answer(q.request_id!, "yes")).toBe(true);
    await expect(answer).resolves.toBe("yes");
  });

  it("ask times out", async () => {
    const [h, store] = await openHITL(20);
    h.setEmit(() => {});

    await expect(h.ask(undefined, "agent-1", "Proceed?", null)).rejects.toThrow();
    // Row is marked timed_out — no longer pending.
    expect(store.humanRequestGetPending("agent-1")).toBeNull();
  });

  it("ask is cancellable", async () => {
    const [h] = await openHITL(60_000);
    h.setEmit(() => {});

    const ctrl = new AbortController();
    ctrl.abort();
    await expect(h.ask(ctrl.signal, "agent-1", "Proceed?", null)).rejects.toThrow(/abort|cancel/i);
  });

  it("answer with no waiter is false", async () => {
    const [h] = await openHITL(60_000);
    expect(h.answer("missing", "x")).toBe(false);
  });

  it("tracks interactive sessions", async () => {
    const [h] = await openHITL(60_000);
    expect(h.isInteractive("a")).toBe(false);
    h.markInteractive("a");
    expect(h.isInteractive("a")).toBe(true);
  });
});
