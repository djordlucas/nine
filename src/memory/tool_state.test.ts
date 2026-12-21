import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import { ToolStateQuotaError, type ToolStateQuota } from "./tool_state.js";
import "./tool_state.js";

const zero: ToolStateQuota = { maxKeys: 0, maxValueKB: 0, maxTotalKB: 0, ttlMs: 0 };

// Port of internal/memory/tool_state_test.go.
describe("tool state round-trip", () => {
  it("sets, replaces, deletes", async () => {
    const store = await openTestStore();

    expect(store.toolStateGet("geocode", "", "nope")[1]).toBe(false);

    store.toolStateSet("geocode", "", "etag", "abc123", zero);
    const [got, found] = store.toolStateGet("geocode", "", "etag");
    expect(found).toBe(true);
    expect(got).toBe("abc123");

    // Replacing a key keeps one row rather than accumulating.
    store.toolStateSet("geocode", "", "etag", "def456", zero);
    expect(store.toolStateUsage("geocode", "")[0]).toBe(1);

    store.toolStateDelete("geocode", "", "etag");
    expect(store.toolStateGet("geocode", "", "etag")[1]).toBe(false);
    // Deleting an absent key is not an error.
    store.toolStateDelete("geocode", "", "etag");
  });

  it("isolates namespaces by (tool, scope)", async () => {
    const store = await openTestStore();

    const cases: Array<[string, string, string]> = [
      ["alpha", "", "alpha-tool-scope"],
      ["beta", "", "beta-tool-scope"],
      ["alpha", "conv-1", "alpha-conv-1"],
      ["alpha", "conv-2", "alpha-conv-2"],
    ];
    for (const [tool, scope, val] of cases) {
      store.toolStateSet(tool, scope, "k", val, zero);
    }
    for (const [tool, scope, want] of cases) {
      const [got, found] = store.toolStateGet(tool, scope, "k");
      expect(found, `${tool},${scope}`).toBe(true);
      expect(got, `${tool},${scope}`).toBe(want);
    }
  });

  it("lists by literal prefix without LIKE wildcards", async () => {
    const store = await openTestStore();

    for (const k of ["seen:a", "seen:b", "cursor", "seen_other"]) {
      store.toolStateSet("watch", "", k, "v", zero);
    }

    expect(store.toolStateList("watch", "", "")).toHaveLength(4);

    const got = store.toolStateList("watch", "", "seen:")!;
    expect(got).toEqual(["seen:a", "seen:b"]);

    // The wildcard in a literal prefix must not match: "seen_" is a key prefix,
    // not "seen" followed by any character.
    expect(store.toolStateList("watch", "", "seen_")).toEqual(["seen_other"]);
  });
});

describe("tool state quotas", () => {
  it("enforces max keys, value size and total size", async () => {
    const store = await openTestStore();

    // max keys
    const keyed: ToolStateQuota = { ...zero, maxKeys: 2 };
    store.toolStateSet("keyed", "", "a", "v", keyed);
    store.toolStateSet("keyed", "", "b", "v", keyed);
    expect(() => store.toolStateSet("keyed", "", "c", "v", keyed)).toThrowError(ToolStateQuotaError);
    // Rewriting an existing key is not a new key and must still be allowed.
    store.toolStateSet("keyed", "", "a", "v2", keyed);

    // max value size
    const sized: ToolStateQuota = { ...zero, maxValueKB: 1 };
    expect(() => store.toolStateSet("sized", "", "big", "x".repeat(2048), sized)).toThrowError(ToolStateQuotaError);
    store.toolStateSet("sized", "", "ok", "x".repeat(512), sized);

    // max total
    const total: ToolStateQuota = { ...zero, maxTotalKB: 1 };
    store.toolStateSet("total", "", "a", "x".repeat(600), total);
    expect(() => store.toolStateSet("total", "", "b", "x".repeat(600), total)).toThrowError(ToolStateQuotaError);
  });
});

describe("tool state expiry", () => {
  it("hides lapsed values on read and sweeps them", async () => {
    const store = await openTestStore();

    // A TTL that lapses while the test runs: the value must become invisible
    // on time, not only once the sweeper next ticks.
    const brief: ToolStateQuota = { ...zero, ttlMs: 1 };
    store.toolStateSet("ttl", "", "gone", "v", brief);
    await new Promise((r) => setTimeout(r, 20));
    expect(store.toolStateGet("ttl", "", "gone")[1]).toBe(false);
    expect(store.toolStateList("ttl", "", "") ?? []).toHaveLength(0);

    const live: ToolStateQuota = { ...zero, ttlMs: 3_600_000 };
    store.toolStateSet("ttl", "", "stays", "v", live);

    // The lapsed row is swept; the live one is not.
    expect(store.toolStateExpire()).not.toBe(0);
    expect(store.toolStateGet("ttl", "", "stays")[1]).toBe(true);
  });
});

describe("tool state swap", () => {
  it("is a compare-and-set", async () => {
    const store = await openTestStore();

    // null expected means create-if-absent.
    expect(store.toolStateSwap("cas", "", "k", null, "first", zero)).toBe(true);
    expect(store.toolStateSwap("cas", "", "k", null, "second", zero)).toBe(false);

    // A stale expectation does not take.
    expect(store.toolStateSwap("cas", "", "k", "wrong", "third", zero)).toBe(false);
    expect(store.toolStateGet("cas", "", "k")[0]).toBe("first");

    expect(store.toolStateSwap("cas", "", "k", "first", "third", zero)).toBe(true);
    expect(store.toolStateGet("cas", "", "k")[0]).toBe("third");
  });

  it("lets exactly one of N racing swaps win", async () => {
    const store = await openTestStore();
    store.toolStateSet("race", "", "k", "start", zero);

    const racers = 8;
    const wins = await Promise.all(
      Array.from({ length: racers }, () => Promise.resolve().then(() =>
        store.toolStateSwap("race", "", "k", "start", "winner", zero),
      )),
    );
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(store.toolStateGet("race", "", "k")[0]).toBe("winner");
  });

  it("drops one scope without touching another", async () => {
    const store = await openTestStore();

    for (const scope of ["conv-1", "conv-2"]) {
      for (const k of ["a", "b"]) {
        store.toolStateSet("scoped", scope, k, "v", zero);
      }
    }
    store.toolStateDropScope("scoped", "conv-1");
    expect(store.toolStateList("scoped", "conv-1", "") ?? []).toHaveLength(0);
    expect(store.toolStateList("scoped", "conv-2", "")).toHaveLength(2);
  });
});
