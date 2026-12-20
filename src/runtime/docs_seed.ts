import { createHash } from "node:crypto";
import { log } from "../util/logger.js";
import { sections as docSections, embedText, type Section } from "../docindex/docindex.js";
import type { Embedder } from "../embed/embedder.js";
import type { Store } from "../memory/db.js";
import { DocsNamespace } from "../memory/vectors.js";

// docsFingerprintKey records the corpus + embedder fingerprint of the current
// index. It lives under the protected "self/" prefix: Nine can read it when
// reasoning about its own state but cannot delete it out from under the seeder.
const docsFingerprintKey = "self/docs-index-fingerprint";

// SeedDocs indexes the embedded docs and spec into memory.DocsNamespace so doc_search
// can rank them. Like the skill seeders it runs on every boot with the binary
// as the source of truth, but it is fingerprinted rather than unconditional:
// embedding a few hundred sections is one cheap local pass under the default
// keyword embedder and a few hundred HTTP round trips under Ollama, and the
// corpus only changes when the binary does. When the fingerprint matches, boot
// costs one KV read.
//
// embedderID identifies the embedding provider/model. It is part of the
// fingerprint because vectors from one embedder are meaningless to another, so
// switching providers must force a rebuild even though the docs did not change.
// A null embedder skips indexing entirely — there is nothing to rank against,
// and the builder omits doc_search from the advertised set to match.
export async function seedDocs(store: Store, embedder: Embedder | null, embedderID: string): Promise<void> {
  if (embedder === null) {
    return;
  }
  const sections = await docSections();

  const want = docsFingerprint(sections, embedderID);
  const [got, found] = store.get(docsFingerprintKey);
  if (found && got === want) {
    log.info("docs index up to date", "sections", sections.length);
    return;
  }

  // The namespace is derived state, so rebuild it wholesale rather than
  // reconciling: a section that was renamed, merged, or split leaves an
  // address behind that no longer resolves, and a stale hit is worse than a
  // missing one — it sends the agent to read a section that is not there.
  store.vectorDeleteNamespace(DocsNamespace);

  let indexed = 0;
  let failed = 0;
  for (const s of sections) {
    let vec: number[];
    try {
      vec = await embedder.embed(undefined, embedText(s));
    } catch {
      failed++;
      continue;
    }
    store.vectorStore(DocsNamespace + ":" + s.addr, DocsNamespace, s.addr, vec);
    indexed++;
  }

  // Only claim the fingerprint for a complete index. A partial pass (an
  // embedder that went away mid-run) must retry on the next boot rather than
  // leaving Nine with a half-searchable manual it believes is whole.
  if (failed === 0) {
    store.set(docsFingerprintKey, want);
  }
  log.info("indexed bundled docs", "sections", indexed, "failed", failed);
}

// docsFingerprint hashes every section address and body together with the
// embedder identity, so any edit, addition, removal, or provider switch changes
// it. Sections arrive in a deterministic order (bundles, then topics sorted by
// name, then document order), so the hash is stable across boots.
export function docsFingerprint(sections: Section[], embedderID: string): string {
  const h = createHash("sha256");
  h.update(`embedder:${embedderID}\n`);
  for (const s of sections) {
    h.update(`${s.addr}\n${s.body}\n`);
  }
  return h.digest("hex");
}
