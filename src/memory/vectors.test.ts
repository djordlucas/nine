import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./vectors.js";

// Port of internal/memory/vectors_test.go.
describe("vector store and query", () => {
  it("returns nearest neighbours ordered by descending similarity", async () => {
    const store = await openTestStore();

    // Three unit vectors in a namespace; a query closest to "a".
    store.vectorStore("id-a", "ns", "a", [1, 0, 0]);
    store.vectorStore("id-b", "ns", "b", [0, 1, 0]);
    store.vectorStore("id-c", "ns", "c", [0.9, 0.1, 0]);

    const res = store.vectorQuery("ns", [1, 0, 0], 3);
    expect(res).toHaveLength(3);
    // Ordered by descending similarity: a (1.0) ≥ c (~0.99) ≥ b (0).
    expect(res[0]!.key).toBe("a");
    expect(res[res.length - 1]!.key).toBe("b");
    expect(res[0]!.score).toBeGreaterThanOrEqual(res[1]!.score);
    expect(res[1]!.score).toBeGreaterThanOrEqual(res[2]!.score);
  });

  it("isolates namespaces, rejects empty vectors and deletes", async () => {
    const store = await openTestStore();
    store.vectorStore("x", "ns1", "x", [1, 0]);
    store.vectorStore("y", "ns2", "y", [1, 0]);

    // A query in ns1 never sees ns2's vectors.
    const res = store.vectorQuery("ns1", [1, 0], 5);
    expect(res).toHaveLength(1);
    expect(res[0]!.key).toBe("x");

    // Empty vector is rejected.
    expect(() => store.vectorStore("z", "ns1", "z", [])).toThrow();

    // Delete removes a vector.
    store.vectorDelete("x");
    expect(store.vectorQuery("ns1", [1, 0], 5)).toHaveLength(0);
  });

  it("upserts by id instead of duplicating", async () => {
    const store = await openTestStore();
    store.vectorStore("same", "ns", "k", [1, 0, 0]);
    store.vectorStore("same", "ns", "k", [0, 1, 0]);

    const res = store.vectorQuery("ns", [0, 1, 0], 5);
    expect(res).toHaveLength(1);
    expect(res[0]!.score).toBeGreaterThan(0.99);
  });
});
