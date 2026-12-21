import { describe, expect, it } from "vitest";
import { DefaultPageLimit, MaxPageLimit, paginate, type pageParams } from "./params.js";
import { derefBool, page } from "./strict.js";

// Port of internal/api/params_test.go.
describe("page bounds", () => {
  it("defaults limit and offset", () => {
    const [p, err] = page(undefined, undefined);
    expect(err).toBeNull();
    expect(p.limit).toBe(DefaultPageLimit);
    expect(p.offset).toBe(0);
  });

  it("accepts explicit values", () => {
    const [p, err] = page(10, 25);
    expect(err).toBeNull();
    expect(p.limit).toBe(10);
    expect(p.offset).toBe(25);
  });

  it("rejects out-of-range values rather than clamping", () => {
    const cases: Array<[string, number | undefined, number | undefined]> = [
      ["limit zero", 0, undefined],
      ["limit negative", -1, undefined],
      ["limit above maximum", MaxPageLimit + 1, undefined],
      ["offset negative", undefined, -1],
    ];
    for (const [name, limit, offset] of cases) {
      const [, err] = page(limit, offset);
      expect(err, name).not.toBeNull();
    }
  });

  it("accepts the maximum limit", () => {
    const [p, err] = page(MaxPageLimit, undefined);
    expect(err).toBeNull();
    expect(p.limit).toBe(MaxPageLimit);
  });
});

describe("derefBool", () => {
  it("treats absent as false", () => {
    expect(derefBool(undefined)).toBe(false);
    expect(derefBool(true)).toBe(true);
    expect(derefBool(false)).toBe(false);
  });
});

describe("paginate", () => {
  const items = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

  it("serves each window with echoed bounds and has_more", () => {
    const cases: Array<[string, pageParams, number[], number, boolean]> = [
      ["first page", { limit: 3, offset: 0 }, [0, 1, 2], 10, true],
      ["middle page", { limit: 3, offset: 3 }, [3, 4, 5], 10, true],
      ["last partial page", { limit: 3, offset: 9 }, [9], 10, false],
      ["limit exceeds total", { limit: 50, offset: 0 }, items, 10, false],
      ["offset at end", { limit: 3, offset: 10 }, [], 10, false],
      ["offset past end", { limit: 3, offset: 999 }, [], 10, false],
    ];
    for (const [name, params, wantPage, wantTotal, wantHasMore] of cases) {
      const [got, pagination] = paginate(items, params);
      expect(got, name).toEqual(wantPage);
      expect(pagination.total, name).toBe(wantTotal);
      expect(pagination.has_more, name).toBe(wantHasMore);
      expect(pagination.limit, name).toBe(params.limit);
      expect(pagination.offset, name).toBe(params.offset);
    }
  });

  it("returns an empty array, not null, for an empty page", () => {
    const [got] = paginate([1, 2, 3], { limit: 10, offset: 99 });
    expect(got).toEqual([]);
  });

  it("handles a null input", () => {
    const [got, pagination] = paginate(null, { limit: 10, offset: 0 });
    expect(got).toEqual([]);
    expect(pagination.total).toBe(0);
    expect(pagination.has_more).toBe(false);
  });
});
