import { describe, expect, it } from "vitest";

import type { VectorResult } from "../memory/vectors.js";
import { composeEnrichment, memoryEnrichmentFn, type memoryReader } from "./memory_surface.js";

// Port of internal/runtime/memory_surface_test.go.

// fakeMemoryReader scripts the two reads the memory surfacer makes: rank the
// pool (VectorQuery) then resolve each hit's current value (Get).
class fakeMemoryReader {
  matches: VectorResult[];
  values: Record<string, string>;

  constructor(matches: VectorResult[], values: Record<string, string>) {
    this.matches = matches;
    this.values = values;
  }

  vectorQuery(_ns: string, _v: ArrayLike<number>, _k: number): VectorResult[] {
    return this.matches;
  }
  get(key: string): [string, boolean] {
    return [this.values[key] ?? "", key in this.values];
  }
}

const topN = 3; // memorySurfaceTopN (memory_surface.ts, unexported)

describe("memoryEnrichment", () => {
  it("surfaces above-threshold memories", () => {
    const r = new fakeMemoryReader(
      [
        { key: "prefers-postgres", score: 0.91 },
        { key: "stale-below-floor", score: 0.4 }, // below threshold — skipped
        { key: "prefers-tabs", score: 0.72 },
      ],
      {
        "prefers-postgres": "user runs Postgres, not SQLite",
        "stale-below-floor": "irrelevant",
        "prefers-tabs": "indent with tabs",
      },
    );
    const got = memoryEnrichmentFn(r as unknown as memoryReader)(undefined, [1, 0, 0]);
    expect(got).toContain("user runs Postgres, not SQLite");
    expect(got).toContain("indent with tabs");
    expect(got).not.toContain("irrelevant");
  });

  it("caps at the top N by score", () => {
    const matches: VectorResult[] = [];
    const values: Record<string, string> = {};
    for (const [i, k] of ["a", "b", "c", "d", "e"].entries()) {
      matches.push({ key: k, score: 0.99 - 0.01 * i });
      values[k] = "value-" + k;
    }
    const r = new fakeMemoryReader(matches, values);
    const got = memoryEnrichmentFn(r as unknown as memoryReader)(undefined, [1, 0, 0]);
    const n = got.split("value-").length - 1;
    expect(n).toBe(topN);
    // The top-N by score are kept; lower-ranked ones are dropped.
    expect(got).toContain("value-a");
    expect(got).not.toContain("value-d");
    expect(got).not.toContain("value-e");
  });

  it("is silent with no query vector or a deleted hit", () => {
    const r = new fakeMemoryReader([{ key: "k", score: 0.99 }], { k: "v" });
    expect(memoryEnrichmentFn(r as unknown as memoryReader)(undefined, [])).toBe("");
    const deleted = new fakeMemoryReader([{ key: "gone", score: 0.99 }], {});
    expect(memoryEnrichmentFn(deleted as unknown as memoryReader)(undefined, [1, 0, 0])).toBe("");
  });
});

describe("composeEnrichment", () => {
  it("joins non-empty parts and stays null when all nil", () => {
    const a = (_s: AbortSignal | undefined, _q: number[]) => "AAA";
    const b = (_s: AbortSignal | undefined, _q: number[]) => "";
    const c = (_s: AbortSignal | undefined, _q: number[]) => "CCC";

    expect(composeEnrichment(null, null)).toBeNull();
    const fn = composeEnrichment(a, b, c);
    expect(fn).not.toBeNull();
    const got = fn!(undefined, [1]);
    expect(got).toBe("AAA\n\nCCC");
  });
});
