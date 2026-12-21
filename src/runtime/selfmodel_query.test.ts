import { describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import { dial, makeFactory, seqProvider } from "./harness.test.js";
import { startDaemon } from "./harness.test.js";

// Port of internal/runtime/selfmodel_query_test.go.

// The self_model query returns the keys every turn's block carries, in its
// order, leaving out one never written and a self/ key the block does not read.
describe("self_model query", () => {
  it("returns the carried keys in order", async () => {
    const store = await openTestStore();
    for (const [k, v] of [
      ["self/learned", "2026-10-18: prefers short replies"],
      ["self/identity", "Nine, a daemon"],
      ["self/_bootstrapped", "1"],
    ] as Array<[string, string]>) {
      store.set(k, v);
    }
    const [d, sock] = await startDaemon(makeFactory(seqProvider([])), null, null);
    d.configureMemory(store);

    const got = await (await dial(sock)).selfModel();
    const want = [
      { key: "self/identity", value: "Nine, a daemon" },
      { key: "self/learned", value: "2026-10-18: prefers short replies" },
    ];
    expect(got.length).toBe(want.length);
    expect(got[0]).toEqual(want[0]);
    expect(got[1]).toEqual(want[1]);
  });

  // The memory queries list every key with its size, and read one; a missing
  // key is an error naming it.
  it("memory queries list and read", async () => {
    const store = await openTestStore();
    for (const [k, v] of [["notes/a", "hello"], ["self/identity", "Nine"]] as Array<[string, string]>) {
      store.set(k, v);
    }
    const [d, sock] = await startDaemon(makeFactory(seqProvider([])), null, null);
    d.configureMemory(store);
    const c = await dial(sock);

    const list = await c.memoryList();
    expect(list.length).toBe(2);
    expect(list[0]!.key).toBe("notes/a");
    expect(list[0]!.bytes).toBe(5);
    expect(list[0]!.updated_at).not.toBe("");
    const v = await c.memoryGet("self/identity");
    expect(v.value).toBe("Nine");
    await expect(c.memoryGet("nope")).rejects.toThrow();
  });
});
