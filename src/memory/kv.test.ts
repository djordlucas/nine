import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./kv.js";

describe("KV store", () => {
  it("round-trips, overwrites and deletes", async () => {
    const store = await openTestStore();

    // Missing key: found=false, no error.
    const [_, found0] = store.get("nope");
    expect(found0).toBe(false);

    store.set("self/name", "nine");
    const [got, found] = store.get("self/name");
    expect(found).toBe(true);
    expect(got).toBe("nine");

    // Set overwrites (upsert on key).
    store.set("self/name", "NINE");
    expect(store.get("self/name")[0]).toBe("NINE");

    // Delete removes.
    store.delete("self/name");
    expect(store.get("self/name")[1]).toBe(false);
  });

  it("lists by prefix", async () => {
    const store = await openTestStore();
    for (const k of ["self/a", "self/b", "other/c"]) {
      store.set(k, "v");
    }
    const keys = store.list("self/") ?? [];
    expect(keys).toHaveLength(2);
    for (const k of keys) {
      expect(k).not.toBe("other/c"); // prefix scan cannot leak
    }
    // Empty prefix lists all.
    expect((store.list("") ?? []).length).toBe(3);
    // KVGetString convenience: empty string for a missing key.
    expect(store.kvGetString("missing")).toBe("");
  });
});
