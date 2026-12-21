import { describe, expect, it } from "vitest";

import type { RelatedSession } from "../memory/related.js";
import type { VectorResult } from "../memory/vectors.js";
import { relatedEnrichmentFn, type relatedReader } from "./related_surface.js";

// Port of internal/runtime/related_surface_test.go.

// fakeRelatedReader scripts the three reads the surfacer makes.
class fakeRelatedReader {
  links: RelatedSession[];
  matches: VectorResult[];
  gists: Record<string, string>;

  constructor(links: RelatedSession[], matches: VectorResult[], gists: Record<string, string>) {
    this.links = links;
    this.matches = matches;
    this.gists = gists;
  }

  relatedSessions(_agentID: string): RelatedSession[] {
    return this.links;
  }
  vectorQuery(_ns: string, _v: ArrayLike<number>, _k: number): VectorResult[] {
    return this.matches;
  }
  latestTurnResult(agentID: string): string {
    return this.gists[agentID] ?? "";
  }
}

describe("relatedEnrichment", () => {
  it("surfaces a relevant recorded link", () => {
    const r = new fakeRelatedReader(
      [{ related_agent_id: "B", score: 0.9, updated_at: "" }],
      [
        { key: "A", score: 0.99 }, // self — skipped
        { key: "B", score: 0.88 }, // linked + above threshold — surfaced
      ],
      { B: "we chose Postgres over SQLite" },
    );
    const got = relatedEnrichmentFn(r as unknown as relatedReader, "A")(undefined, [1, 0, 0]);
    expect(got).toContain("we chose Postgres over SQLite");
  });

  it("is silent when the query is not relevant to the link", () => {
    const r = new fakeRelatedReader(
      [{ related_agent_id: "B", score: 0.9, updated_at: "" }],
      [{ key: "B", score: 0.4 }], // below threshold
      { B: "unrelated topic" },
    );
    expect(relatedEnrichmentFn(r as unknown as relatedReader, "A")(undefined, [1, 0, 0])).toBe("");
  });

  it("is silent when the match is not a recorded link", () => {
    const r = new fakeRelatedReader(
      [{ related_agent_id: "B", score: 0.9, updated_at: "" }],
      [{ key: "C", score: 0.95 }], // relevant but unlinked
      { C: "some other session" },
    );
    expect(relatedEnrichmentFn(r as unknown as relatedReader, "A")(undefined, [1, 0, 0])).toBe("");
  });

  it("is silent with no links or no query", () => {
    const withLinks = new fakeRelatedReader(
      [{ related_agent_id: "B", score: 0.9, updated_at: "" }],
      [{ key: "B", score: 0.9 }],
      { B: "gist" },
    );
    expect(relatedEnrichmentFn(withLinks as unknown as relatedReader, "A")(undefined, [])).toBe("");
    const noLinks = new fakeRelatedReader([], [], {});
    expect(relatedEnrichmentFn(noLinks as unknown as relatedReader, "A")(undefined, [1, 0, 0])).toBe("");
  });

  it("skips a link with an empty gist", () => {
    const r = new fakeRelatedReader(
      [{ related_agent_id: "B", score: 0.9, updated_at: "" }],
      [{ key: "B", score: 0.88 }],
      {},
    );
    expect(relatedEnrichmentFn(r as unknown as relatedReader, "A")(undefined, [1, 0, 0])).toBe("");
  });
});
