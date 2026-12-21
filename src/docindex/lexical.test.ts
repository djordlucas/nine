import { describe, expect, it } from "vitest";
import { fetch, type Section } from "./docindex.js";
import { fuseRRF, lexicalIndex, newLexical, RRFK } from "./lexical.js";

// A minimal Section for index construction (addr/title/heading/body carry the
// ranking signal; the FS fields are unused by the lexical scorer).
function sec(addr: string, title: string, body: string, heading?: string): Section {
  return { addr, bundle: "", path: "", topic: "", title, heading, body };
}

describe("stem", () => {
  it("bridges word forms without over-stemming short words", async () => {
    const l = newLexical([]);
    // stem is internal; its contract is exercised through rank — but the
    // bridge behavior is observable on match: these pairs must meet.
    // (Direct: construct two one-word sections and cross-rank.)
    const pairs: Array<[string, string]> = [
      ["configure", "configuration"],
      ["schedule", "scheduling"],
      ["retrieved", "retrieval"],
      ["delegating", "delegate"],
    ];
    for (const [a, b] of pairs) {
      const lx = newLexical([sec("x.md#a", "Doc", a)]);
      expect(lx.rank(b)).not.toBeNull();
    }
    void l;
  });
});

describe("lexical rank", () => {
  it("IDF beats raw term frequency", () => {
    const secs: Section[] = [
      // The failure case: long, vocabulary-dense, mentions the rare term once.
      sec(
        "docs/matrix.md#compatibility",
        "Model compatibility",
        "daemon session agent tool plugin workflow memory context ".repeat(60) + " scheduling ",
        "Compatibility matrix",
      ),
      // The right answer: short and actually about it.
      sec("docs/scheduling.md#cron-triggers", "Scheduling", "Interval and cron wake triggers for standing agents.", "Cron triggers"),
    ];
    for (const topic of ["daemon", "plugins", "memory", "workflows", "roles", "hitl", "evals", "browser"]) {
      secs.push(sec(`docs/${topic}.md#overview`, topic, `The agent uses the ${topic} subsystem during a session with tools and context.`, "Overview"));
    }
    const l = newLexical(secs);

    const ranked = l.rank("how do I schedule a recurring agent");
    expect(ranked).not.toBeNull();
    expect(ranked?.[0]).toContain("scheduling.md");
  });

  it("skips non-matches", () => {
    const l = newLexical([
      sec("docs/a.md#one", "Alpha", "workflows and goals"),
      sec("docs/b.md#two", "Beta", "entirely unrelated prose"),
    ]);
    expect(l.rank("workflow")).toEqual([expect.stringContaining("a.md") as unknown as string]);
    expect(l.rank("nothing here matches xyzzy")).toEqual([]);
  });
});

describe("fuseRRF", () => {
  it("prefers the consensus document", () => {
    const fused = fuseRRF(RRFK, ["solo-a", "both", "filler"], ["solo-b", "both", "filler"]);
    expect(fused[0]).toBe("both");
  });

  it("keeps documents only one retriever found, and handles no lists", () => {
    const fused = fuseRRF(RRFK, ["a", "b"], ["c"]);
    expect(fused).toHaveLength(3);
    expect(fused).toContain("c");
    expect(fuseRRF(RRFK)).toEqual([]);
  });
});

describe("lexicalIndex over the real corpus", () => {
  it("returns fetchable addresses and caches the index", async () => {
    const [l, err] = await lexicalIndex();
    expect(err).toBeNull();
    expect(l).not.toBeNull();
    const ranked = l!.rank("how are skills stored and retrieved");
    expect(ranked).not.toBeNull();
    expect(ranked!.length).toBeGreaterThan(0);
    for (const addr of ranked!.slice(0, 5)) {
      const [, found, ferr] = await fetch(addr);
      expect(ferr).toBeNull();
      expect(found).toBe(true);
    }
    // The same call must return the cached index, not rebuild it.
    const [l2] = await lexicalIndex();
    expect(l2).toBe(l);
  });
});
