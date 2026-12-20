import { log } from "./log.js";
import type { RelatedSession } from "../memory/related.js";
import type { VectorResult } from "../memory/vectors.js";

// sessionIndexNamespace is the pgvector namespace the RelatedIndexer writes one
// embedding per completed turn into, keyed by the session's agent id
// (subscribers.indexNamespace). The surfacer queries it to rank recorded links
// by relevance to the *current* turn.
const sessionIndexNamespace = "session-index";

// relatedSurfaceThreshold is the minimum current-query similarity a linked
// session must clear to be surfaced. It is deliberately lower than the indexer's
// 0.75 *linking* threshold: a link compares two answers, but surfacing compares
// the user's *question* to a prior answer, and a question is structurally less
// similar to its answer than two answers are to each other. Live measurement
// (nomic-embed-text) put an on-topic question at ~0.70 against the matching
// session and an off-topic one at ~0.34 — 0.6 sits well inside that gap, so
// genuine relevance surfaces while off-topic questions stay silent.
const relatedSurfaceThreshold = 0.6;

// relatedReader is the narrow read surface the enrichment needs from the store.
export interface relatedReader {
  relatedSessions(agentID: string): RelatedSession[] | null;
  vectorQuery(namespace: string, vector: ArrayLike<number>, topK: number): VectorResult[];
  latestTurnResult(agentID: string): string;
}

// relatedEnrichmentFn builds the per-turn pull-surfacing function for one
// session (adr/reactive-events.md phase 3). It reads the recorded
// related_sessions links the out-of-band indexer maintains and surfaces the one
// most relevant to the current query, as a compact note the context builder
// places under its token budget. It never calls a generative LLM and never
// touches the active session; the value reaches the user only because their own
// question made a prior session relevant — pull, not push.
//
// Relevance gate: a recorded link is surfaced only when the current query is
// itself close (>= relatedSurfaceThreshold) to that session's index vector, so a
// link formed from an earlier, now-off-topic turn stays silent.
export function relatedEnrichmentFn(
  r: relatedReader,
  agentID: string,
): (signal: AbortSignal | undefined, queryVec: number[]) => string {
  return (_signal, queryVec) => {
    log.debug("relatedEnrichmentFn called", "agentID", agentID, "queryVec_len", queryVec.length);
    if (agentID === "" || queryVec.length === 0) {
      log.debug("relatedEnrichmentFn empty agentID or query");
      return "";
    }
    let links: RelatedSession[] | null;
    try {
      links = r.relatedSessions(agentID);
    } catch (err) {
      log.warn("relatedEnrichmentFn RelatedSessions failed", "agentID", agentID, "err", err);
      return "";
    }
    if (links === null || links.length === 0) {
      log.debug("relatedEnrichmentFn no links", "agentID", agentID);
      return "";
    }
    log.debug("relatedEnrichmentFn got links", "agentID", agentID, "count", links.length);
    const linked: Map<string, boolean> = new Map();
    for (const l of links) {
      linked.set(l.related_agent_id, true);
    }

    // Rank the recorded links by their similarity to *this* query.
    let matches: VectorResult[];
    try {
      matches = r.vectorQuery(sessionIndexNamespace, queryVec, links.length + 5);
    } catch (err) {
      log.warn("relatedEnrichmentFn VectorQuery failed", "agentID", agentID, "err", err);
      return "";
    }
    log.debug("relatedEnrichmentFn got matches", "agentID", agentID, "count", matches.length);
    for (const m of matches) {
      if (m.key === agentID || m.score < relatedSurfaceThreshold || !linked.get(m.key)) {
        log.debug("relatedEnrichmentFn skipping match", "key", m.key, "score", m.score, "linked", linked.get(m.key) ?? false);
        continue;
      }
      let gist: string;
      try {
        gist = r.latestTurnResult(m.key);
      } catch (err) {
        log.warn("relatedEnrichmentFn LatestTurnResult failed", "key", m.key, "err", err);
        continue;
      }
      if (gist === "") {
        log.debug("relatedEnrichmentFn empty gist", "key", m.key);
        continue;
      }
      log.debug("relatedEnrichmentFn returning result", "key", m.key);
      return (
        "Related earlier session - the user has worked on a closely related topic before; " +
        "draw on it only if it helps, and don't assume they remember it:\n" +
        gist
      );
    }
    log.debug("relatedEnrichmentFn no matching session", "agentID", agentID);
    return "";
  };
}
