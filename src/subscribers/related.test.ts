import { describe, expect, it } from "vitest";
import { embedderFunc } from "../embed/embedder.js";
import type { SessionEvent } from "../memory/events.js";
import type { VectorResult } from "../memory/vectors.js";
import { newRelatedIndexer, type RelatedStore } from "./related.js";

interface storedVec {
  id: string;
  namespace: string;
  key: string;
}
interface link {
  agentID: string;
  relatedID: string;
  score: number;
}

// fakeRelatedStore records writes and returns a scripted vectorQuery result.
class fakeRelatedStore implements RelatedStore {
  stored: storedVec[] = [];
  links: link[] = [];
  constructor(public queryResults: VectorResult[] = []) {}

  vectorStore(id: string, namespace: string, key: string): void {
    this.stored.push({ id, namespace, key });
  }
  vectorQuery(): VectorResult[] {
    return this.queryResults;
  }
  relatedSessionAdd(agentID: string, relatedID: string, score: number): void {
    this.links.push({ agentID, relatedID, score });
  }
}

function fixedEmbedder() {
  return embedderFunc(async () => [1, 0, 0]);
}

function turnEnd(agentID: string, seq: number, result: string): SessionEvent {
  return { agent_id: agentID, seq, span_id: "t", type: "turn_end", payload: { result } };
}

describe("RelatedIndexer", () => {
  it("links and indexes a turn_end", async () => {
    const store = new fakeRelatedStore([
      { key: "A", score: 0.99 }, // self — excluded
      { key: "B", score: 0.9 }, // linked
      { key: "B", score: 0.88 }, // duplicate B — deduped
      { key: "C", score: 0.5 }, // below threshold — excluded
    ]);
    const idx = newRelatedIndexer(store, fixedEmbedder());

    await idx.handle(undefined, turnEnd("A", 42, "let's talk about postgres"));

    // Exactly one link: A → B with B's best score.
    expect(store.links).toEqual([{ agentID: "A", relatedID: "B", score: 0.9 }]);

    // This turn is added to the index under the agent key with a per-event id.
    expect(store.stored).toEqual([{ id: "A:42", namespace: "session-index", key: "A" }]);
  });

  it("skips an empty result", async () => {
    const store = new fakeRelatedStore();
    const idx = newRelatedIndexer(store, fixedEmbedder());
    await idx.handle(undefined, turnEnd("A", 1, "   "));
    expect(store.stored).toHaveLength(0);
    expect(store.links).toHaveLength(0);
  });

  it("matches the subscriber contract", () => {
    const idx = newRelatedIndexer(new fakeRelatedStore(), fixedEmbedder());
    expect(idx.id()).toBe("related-session-indexer");
    expect(idx.types()).toEqual(["turn_end"]);
  });
});
