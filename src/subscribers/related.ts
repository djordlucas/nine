/**
 * Package subscribers holds optional, config-gated journal subscribers that
 * react to session events out-of-band (adr/reactive-events.md §4). They are
 * registered on the daemon, never wired into the agent loop, and enrich derived
 * stores that later user-initiated turns pull from — enrich, don't interject.
 *
 * Port of internal/subscribers/related.go.
 */
import type { Embedder } from "../embed/embedder.js";
import type { SessionEvent } from "../memory/events.js";
import type { VectorResult } from "../memory/vectors.js";

/**
 * indexNamespace is the vector namespace holding one embedding per completed
 * turn, keyed by the session's agent id, used to find topically-similar prior
 * sessions.
 */
const indexNamespace = "session-index";

/** RelatedStore is the derived-store surface the indexer writes to. */
export interface RelatedStore {
  vectorStore(id: string, namespace: string, key: string, vector: number[]): void;
  vectorQuery(namespace: string, vector: number[], topK: number): VectorResult[];
  relatedSessionAdd(agentID: string, relatedAgentID: string, score: number): void;
}

/**
 * RelatedIndexer is a programmatic, out-of-band subscriber: on each turn_end it
 * embeds the answer, links the session to topically-similar prior sessions
 * (recorded in related_sessions), and adds this turn's vector to the index. It
 * makes no generative LLM call and never touches the active session — the value
 * surfaces only when a later turn pulls related_sessions (adr/reactive-events.md
 * §5).
 */
export class RelatedIndexer {
  private readonly store: RelatedStore;
  private readonly embedder: Embedder;
  private readonly topK: number;
  private readonly threshold: number;

  constructor(store: RelatedStore, embedder: Embedder) {
    this.store = store;
    this.embedder = embedder;
    this.topK = 5;
    this.threshold = 0.75;
  }

  id(): string {
    return "related-session-indexer";
  }

  types(): string[] {
    return ["turn_end"];
  }

  /**
   * Handle indexes one completed turn and records its links. Idempotent: the
   * vector id is per-event (agent:seq, overwrites on redelivery) and
   * RelatedSessionAdd upserts, so at-least-once delivery is safe.
   */
  async handle(signal: AbortSignal | undefined, ev: SessionEvent): Promise<void> {
    // Go: json.Unmarshal(ev.Payload, &p) into an anonymous struct{ Result string }.
    // In the TS port payload already holds the parsed JSON value (json.RawMessage →
    // unknown), so this is a narrowing extraction; a present non-string `result`
    // is a type error, exactly as in Go.
    if (ev.payload === undefined) {
      throw new Error("unexpected end of JSON input");
    }
    const p = ev.payload as { result?: unknown } | null;
    const result = p !== null && typeof p === "object" ? p.result : undefined;
    if (result !== undefined && result !== null && typeof result !== "string") {
      throw new Error(
        `json: cannot unmarshal ${typeof result} into Go struct field .result of type string`,
      );
    }
    const text = (typeof result === "string" ? result : "").trim();
    if (text === "") {
      return; // nothing to index (e.g. an errored turn with no answer)
    }
    const vec = await this.embedder.embed(signal, text);
    if (vec.length === 0) {
      return;
    }

    // Link to prior sessions similar to this turn (query before adding self, so
    // the current vector can't match itself). Results are similarity-ordered;
    // keep the best score per distinct other agent above the threshold.
    const matches = this.store.vectorQuery(indexNamespace, vec, this.topK + 1);
    const seen = new Set<string>();
    for (const m of matches) {
      if (m.key === ev.agent_id || seen.has(m.key)) {
        continue;
      }
      if (m.score < this.threshold) {
        continue;
      }
      seen.add(m.key);
      this.store.relatedSessionAdd(ev.agent_id, m.key, m.score);
    }

    // Add this turn to the index for future queries.
    const id = `${ev.agent_id}:${ev.seq}`; // Go: agentID + ":" + strconv.FormatInt(seq, 10)
    this.store.vectorStore(id, indexNamespace, ev.agent_id, vec);
  }
}

/**
 * NewRelatedIndexer builds the indexer. embedder must be non-nil (the subscriber
 * is only registered when embeddings are configured). The 0.75 similarity
 * threshold suits a semantic embedder; the built-in keyword (feature-hashing)
 * embedder scores related-but-distinct text lower, so it links less readily.
 */
export function newRelatedIndexer(store: RelatedStore, embedder: Embedder): RelatedIndexer {
  return new RelatedIndexer(store, embedder);
}
