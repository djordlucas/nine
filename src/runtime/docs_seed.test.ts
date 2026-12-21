import { describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import { DocsNamespace } from "../memory/vectors.js";
import type { Embedder } from "../embed/embedder.js";
import { seedDocs } from "./docs_seed.js";

// Port of internal/runtime/docs_seed_test.go.

// docSeedEmbedder records how many sections were embedded, which is how the
// fingerprint tests observe whether a boot did work or skipped it.
class docSeedEmbedder implements Embedder {
  calls = 0;
  fail = false;

  async embed(_signal: AbortSignal | undefined, text: string): Promise<number[]> {
    this.calls++;
    if (this.fail) {
      throw new Error("embedder unavailable");
    }
    // A trivial deterministic vector: content need not be meaningful for the
    // seeder's bookkeeping, only stable and non-empty.
    return [text.length % 97 / 97, 0.5, 0.25];
  }
}

describe("seedDocs", () => {
  it("indexes the whole bundled corpus", async () => {
    const store = await openTestStore();
    const emb = new docSeedEmbedder();

    await seedDocs(store, emb, "test/v1");
    const n = store.vectorCount(DocsNamespace);
    expect(n).toBeGreaterThanOrEqual(50);
    expect(emb.calls).toBe(n);
  });

  // The property that makes boot-time indexing affordable under a remote
  // embedder: an unchanged binary must not re-embed hundreds of sections on
  // every restart.
  it("skips an unchanged corpus", async () => {
    const store = await openTestStore();
    const emb = new docSeedEmbedder();

    await seedDocs(store, emb, "test/v1");
    const first = emb.calls;

    await seedDocs(store, emb, "test/v1");
    expect(emb.calls).toBe(first);
    expect(store.vectorCount(DocsNamespace)).toBe(first);
  });

  // Vectors from one embedder are meaningless to another, so switching
  // providers must force a rebuild even though the docs are identical.
  it("rebuilds on an embedder change", async () => {
    const store = await openTestStore();
    const emb = new docSeedEmbedder();

    await seedDocs(store, emb, "keyword/");
    const first = emb.calls;

    await seedDocs(store, emb, "ollama/nomic-embed-text");
    expect(emb.calls).toBe(first * 2);
    // A rebuild replaces the namespace rather than doubling it.
    expect(store.vectorCount(DocsNamespace)).toBe(first);
  });

  // A failed pass does not record a fingerprint: a half-indexed manual that
  // Nine believes is whole would silently answer from the sections that
  // happened to make it in.
  it("retries after a partial index", async () => {
    const store = await openTestStore();
    const emb = new docSeedEmbedder();
    emb.fail = true;

    await seedDocs(store, emb, "test/v1");
    expect(store.vectorCount(DocsNamespace)).toBe(0);

    emb.fail = false;
    await seedDocs(store, emb, "test/v1");
    expect(store.vectorCount(DocsNamespace)).toBeGreaterThanOrEqual(50);
  });

  // The no-embeddings deployment: indexing is skipped rather than erroring,
  // matching the builder omitting doc_search.
  it("skips indexing with no embedder", async () => {
    const store = await openTestStore();
    await seedDocs(store, null, "none/");
    expect(store.vectorCount(DocsNamespace)).toBe(0);
  });
});
