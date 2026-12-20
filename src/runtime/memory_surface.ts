import { log } from "./log.js";
import { MemoriesNamespace, type VectorResult } from "../memory/vectors.js";

// memorySurfaceThreshold is the minimum similarity a stored memory must clear
// against the current query to be surfaced. It mirrors relatedSurfaceThreshold:
// both compare the user's question to previously-recorded text, so genuine
// on-topic relevance clears the bar while off-topic turns stay silent.
const memorySurfaceThreshold = 0.6;

// memorySurfaceTopN is the most memories surfaced in one turn. Kept small so
// enrichment informs the turn without crowding it (the context builder also
// caps the whole enrichment band at priority 2.6).
const memorySurfaceTopN = 3;

// memoryReader is the narrow read surface the memory surfacer needs from the
// store: rank the shared memory pool by relevance, then resolve each hit's
// current value from the KV store (the pool stores only embeddings).
export interface memoryReader {
  vectorQuery(namespace: string, vector: ArrayLike<number>, topK: number): VectorResult[];
  get(key: string): [string, boolean];
}

// memoryEnrichmentFn builds the per-turn pull-surfacing function for stored
// key-value memories. Every memory_set is mirrored into memory.MemoriesNamespace
// (keyed by the KV key); this ranks that pool against the current query and
// surfaces the few most relevant memories as advisory enrichment the context
// builder places under its token budget. It never calls a generative LLM.
//
// Values are re-read from the KV store (not from the vector row) so a surfaced
// memory always reflects the latest memory_set, never a stale embedding-time
// snapshot. Framing is deliberately non-authoritative: memories can be out of
// date, so the note tells the model to lean on them only when they help.
export function memoryEnrichmentFn(r: memoryReader): (signal: AbortSignal | undefined, queryVec: number[]) => string {
  return (_signal, queryVec) => {
    log.debug("memoryEnrichmentFn called", "queryVec_len", queryVec.length);
    if (queryVec.length === 0) {
      log.debug("memoryEnrichmentFn empty query");
      return "";
    }
    // Over-fetch a little: some hits are dropped below threshold or because
    // their KV row was deleted between indexing and now.
    let matches: VectorResult[];
    try {
      matches = r.vectorQuery(MemoriesNamespace, queryVec, memorySurfaceTopN + 2);
    } catch (err) {
      log.warn("memoryEnrichmentFn VectorQuery failed", "err", err);
      return "";
    }
    log.debug("memoryEnrichmentFn got matches", "count", matches.length);
    const lines: string[] = [];
    for (const m of matches) {
      if (m.score < memorySurfaceThreshold) {
        log.debug("memoryEnrichmentFn match below threshold", "key", m.key, "score", m.score);
        continue;
      }
      let val: string;
      let found: boolean;
      try {
        [val, found] = r.get(m.key);
      } catch (err) {
        log.warn("memoryEnrichmentFn Get failed", "key", m.key, "err", err);
        continue;
      }
      if (!found || val === "") {
        log.debug("memoryEnrichmentFn key not found or empty", "key", m.key);
        continue;
      }
      log.debug("memoryEnrichmentFn adding memory", "key", m.key, "score", m.score);
      lines.push("- " + m.key + ": " + val);
      if (lines.length >= memorySurfaceTopN) {
        log.debug("memoryEnrichmentFn reached max lines", "count", lines.length);
        break;
      }
    }
    if (lines.length === 0) {
      log.debug("memoryEnrichmentFn no matching memories");
      return "";
    }
    log.debug("memoryEnrichmentFn returning result", "line_count", lines.length);
    return (
      "Related things you noted earlier - draw on them only if they help, " +
      "and don't assume they are still current:\n" +
      lines.join("\n")
    );
  };
}

// composeEnrichment folds several per-turn enrichment functions into one, so the
// loop's single enrichment channel can carry more than one pull-surfacer. It
// invokes each non-nil function in order and joins the non-empty results; the
// shared enrichment token cap (context builder priority 2.6) then applies to the
// combined note. Returns null when no function is supplied, so the loop's
// "enrichment off, no extra path" fast path is preserved.
export function composeEnrichment(
  ...fns: (((signal: AbortSignal | undefined, queryVec: number[]) => string) | null | undefined)[]
): ((signal: AbortSignal | undefined, queryVec: number[]) => string) | null {
  log.debug("composeEnrichment", "fn_count", fns.length);
  const active = fns.filter((f): f is (signal: AbortSignal | undefined, queryVec: number[]) => string => f != null);
  if (active.length === 0) {
    log.debug("composeEnrichment no active functions");
    return null;
  }
  log.debug("composeEnrichment has active functions", "count", active.length);
  return (signal, queryVec) => {
    const parts: string[] = [];
    for (const fn of active) {
      const s = fn(signal, queryVec);
      if (s !== "") {
        parts.push(s);
      }
    }
    return parts.join("\n\n");
  };
}
