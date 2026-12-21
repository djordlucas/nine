import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import { MaxToolVersions } from "./tool_versions.js";
import type { GeneratedTool } from "./tools.js";
import "./tools.js";
import "./tool_versions.js";

// Port of internal/memory/tool_versions_test.go.
describe("tool versions", () => {
  it("keeps replaced versions, caps the history and deletes with the tool", async () => {
    const store = await openTestStore();
    const write = (src: string, prevProcess: string, probation: boolean): number => {
      const t: GeneratedTool = {
        name: "digest",
        description: "",
        call_count: 0,
        version: 0,
        source: src,
        live: true,
        probation,
        written_by: "conv-1",
      };
      return store.generatedToolWrite(t, prevProcess);
    };

    expect(write("v1", "", false)).toBe(1);
    expect(write("v2", `{"id":"gen:digest","every":"1h"}`, true)).toBe(2);

    const cur = store.generatedToolGet("digest")[0];
    expect(cur.version).toBe(2);
    expect(cur.probation).toBe(true);
    expect(cur.source).toBe("v2");
    expect(cur.written_by).toBe("conv-1");

    const [prev, ok] = store.generatedToolVersion("digest", 1);
    expect(ok).toBe(true);
    expect(prev.source).toBe("v1");
    expect(prev.process).toBe(`{"id":"gen:digest","every":"1h"}`);

    // An instance of version 1 proves nothing about version 2.
    store.generatedToolProve("digest", 1);
    expect(store.generatedToolGet("digest")[0].probation).toBe(true);
    store.generatedToolProve("digest", 2);
    expect(store.generatedToolGet("digest")[0].probation).not.toBe(true);

    for (let i = 3; i <= 15; i++) {
      write(`v${i}`, "", false);
    }
    const vs = store.generatedToolVersions("digest");
    expect(vs).toHaveLength(MaxToolVersions);
    expect(vs[0]!.version).toBe(14);
    expect(vs[vs.length - 1]!.version).toBe(5);

    store.generatedToolDelete("digest");
    expect(store.generatedToolVersions("digest")).toHaveLength(0);
  });
});
