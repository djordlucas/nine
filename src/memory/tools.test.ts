import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./tools.js";
import type { Store } from "./db.js";
import type { GeneratedTool } from "./tools.js";

// Port of internal/memory/tools_test.go.
function write(store: Store, name: string, source: string): void {
  const t: GeneratedTool = {
    name,
    description: `${name} does a thing.`,
    input_schema: { type: "object", properties: {} },
    source,
    call_count: 0,
    version: 0,
  };
  store.generatedToolUpsert(t);
}

describe("generated tools", () => {
  it("round-trips a tool with no usage yet", async () => {
    const store = await openTestStore();
    write(store, "iso_week_of", "export default () => 1;");

    const [got, found] = store.generatedToolGet("iso_week_of");
    expect(found).toBe(true);
    expect(got.source).toBe("export default () => 1;");
    expect(got.call_count).toBe(0);
    expect(got.last_called_at ?? "").toBe("");
  });

  it("replaces rather than duplicating on the same name", async () => {
    const store = await openTestStore();
    write(store, "thing", "export default () => 1;");
    write(store, "thing", "export default () => 2;");

    expect(store.generatedToolCount()).toBe(1);
    expect(store.generatedToolGet("thing")[0].source).toBe("export default () => 2;");
  });

  it("preserves usage across a rewrite", async () => {
    const store = await openTestStore();
    write(store, "thing", "export default () => 1;");
    for (let i = 0; i < 3; i++) store.generatedToolTouch("thing");
    write(store, "thing", "export default () => 2;");

    expect(store.generatedToolGet("thing")[0].call_count).toBe(3);
  });

  it("evicts least-recently-called first, never a used tool", async () => {
    const store = await openTestStore();
    for (const n of ["a", "b", "c", "d"]) write(store, n, "export default () => 1;");
    // Timestamps are millisecond-precision; let the creation instant pass so
    // the touches below are strictly newer (Go's test relies on its slower
    // driver for the same separation).
    await new Promise((r) => setTimeout(r, 5));
    // c and a are used; b and d are never called.
    store.generatedToolTouch("c");
    store.generatedToolTouch("a");

    const evicted = store.generatedToolEvictOldest(2)!;
    expect(evicted).toHaveLength(2);
    for (const n of evicted) {
      expect(n).not.toBe("a");
      expect(n).not.toBe("c");
    }
    expect(store.generatedToolGet("a")[1]).toBe(true);
    expect(store.generatedToolGet("c")[1]).toBe(true);
  });

  it("is a no-op under the cap", async () => {
    const store = await openTestStore();
    write(store, "a", "export default () => 1;");

    expect(store.generatedToolEvictOldest(64) ?? []).toHaveLength(0);
  });

  it("deletes", async () => {
    const store = await openTestStore();
    write(store, "scratch", "export default () => 1;");
    store.generatedToolDelete("scratch");
    expect(store.generatedToolGet("scratch")[1]).toBe(false);
  });
});
