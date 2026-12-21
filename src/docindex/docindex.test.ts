import { describe, expect, it } from "vitest";
import { Bundle, embedText, fetch, sections, type Fs, type Section } from "./docindex.js";

// testBundle wraps a synthetic FS so the chunker can be exercised on documents
// shaped for the test rather than on whatever the real corpus happens to hold.
function testBundle(files: Record<string, string>): Bundle {
  const data = new Map(Object.entries(files).map(([p, body]) => [p, new TextEncoder().encode(body)]));
  const fs: Fs = {
    async readFile(path: string): Promise<Uint8Array> {
      const d = data.get(path);
      if (d === undefined) throw new Error(`open ${path}: no such file`);
      return d;
    },
    async stat(path: string) {
      const d = data.get(path);
      if (d !== undefined) return { isDir: false };
      return null;
    },
    async walkDir(fn: (path: string, isDir: boolean) => void) {
      for (const p of [...data.keys()].sort()) fn(p, false);
    },
  };
  return new Bundle(fs, "docs", "test");
}

async function sectionsOf(b: Bundle, name: string): Promise<Section[]> {
  const topics = await b.topics();
  for (const top of topics) {
    if (top.name === name) {
      return await b.sections(top);
    }
  }
  throw new Error(`topic ${JSON.stringify(name)} not found`);
}

describe("sections", () => {
  it("splits at H2, preamble plus one section per heading", async () => {
    const b = testBundle({
      "guide.md": "# Guide\n\nIntro prose.\n\n## First Section\n\nAlpha.\n\n## Second Section\n\nBeta.\n",
    });
    const secs = await sectionsOf(b, "guide");
    expect(secs).toHaveLength(3);
    expect(secs[0]?.heading ?? "").toBe("");
    expect(secs[0]?.body).toContain("Intro prose");
    expect(secs[0]?.addr).toBe("docs/guide.md#guide");
    expect(secs[1]?.addr).toBe("docs/guide.md#first-section");
    expect(secs[1]?.title).toBe("Guide");
    expect(secs[1]?.heading).toBe("First Section");
    expect(secs[1]?.body).not.toContain("Beta");
  });

  it("ignores headings inside code fences", async () => {
    const b = testBundle({
      "guide.md": "# Guide\n\n## Real Section\n\n```markdown\n## Not A Section\n\nsample body\n```\n\nAfter the fence.\n",
    });
    const secs = await sectionsOf(b, "guide");
    for (const s of secs) {
      expect(s.heading).not.toBe("Not A Section");
    }
    const real = secs.find((s) => s.heading === "Real Section");
    expect(real?.body).toContain("Not A Section");
    expect(real?.body).toContain("After the fence");
  });

  it("splits an oversized H2 at its H3s, keeping the lead-in", async () => {
    const filler = "padding text. ".repeat(600);
    const b = testBundle({
      "big.md": "# Big\n\n## Huge\n\nlead-in\n\n### One\n\n" + filler + "\n\n### Two\n\n" + filler + "\n",
    });
    const secs = await sectionsOf(b, "big");
    const headings = secs.map((s) => s.heading ?? "");
    expect(headings).toContain("One");
    expect(headings).toContain("Two");
    expect(secs.some((s) => s.body.includes("lead-in"))).toBe(true);
  });

  it("disambiguates repeated headings in addresses", async () => {
    const b = testBundle({ "repeat.md": "# Repeat\n\n## Notes\n\nfirst\n\n## Notes\n\nsecond\n" });
    const secs = await sectionsOf(b, "repeat");
    const addrs = secs.map((s) => s.addr);
    expect(new Set(addrs).size).toBe(addrs.length);
    expect(new Set(addrs)).toContain("docs/repeat.md#notes");
    expect(new Set(addrs)).toContain("docs/repeat.md#notes-2");
  });
});

describe("over the real bundles", () => {
  it("addresses are unique and every one is fetchable", async () => {
    const secs = await sections();
    expect(secs.length).toBeGreaterThanOrEqual(50);
    const seen = new Set<string>();
    let docsN = 0;
    let specN = 0;
    for (const s of secs) {
      expect(seen.has(s.addr)).toBe(false);
      seen.add(s.addr);
      if (s.bundle === "docs") docsN++;
      if (s.bundle === "spec") specN++;
      expect(s.body).not.toBe("");
    }
    expect(docsN).toBeGreaterThan(0);
    expect(specN).toBeGreaterThan(0);
    for (const s of secs) {
      const [got, found, err] = await fetch(s.addr);
      expect(err).toBeNull();
      expect(found).toBe(true);
      expect(got.body).toBe(s.body);
    }
    // ROADMAP is hidden from the CLI listing; it must not leak in via the index.
    for (const s of secs) {
      expect(s.path).not.toContain("ROADMAP");
    }
  });
});

describe("fetch reference forms", () => {
  it.each(["agent-loop", "agent-loop.md", "docs/agent-loop", "docs/agent-loop.md", "./docs/agent-loop.md"])(
    "%s resolves to the whole document",
    async (ref) => {
      const [sec, found, err] = await fetch(ref);
      expect(err).toBeNull();
      expect(found).toBe(true);
      expect(sec.topic).toBe("agent-loop");
      expect(sec.heading ?? "").toBe("");
    },
  );

  it("resolves a spec contract by path, and refuses an unknown topic", async () => {
    const [, found1, err1] = await fetch("spec/contracts/wire-protocol");
    expect(err1).toBeNull();
    expect(found1).toBe(true);
    const [, found2] = await fetch("no-such-topic");
    expect(found2).toBe(false);
  });
});

describe("fetch of a section is narrower than its document", () => {
  it("returns just the section", async () => {
    const secs = await sections();
    const anchored = secs.find((s) => (s.heading ?? "") !== "" && s.body.length > 200);
    if (anchored === undefined) return; // Go: t.Skip
    let whole: Section | undefined;
    let found = false;
    [whole, found] = (await fetch(anchored.path)).slice(0, 2) as [Section, boolean];
    if (!found) {
      const r = await fetch(`${anchored.bundle}/${anchored.path}`);
      whole = r[0];
      found = r[1];
    }
    expect(found).toBe(true);
    expect(anchored.body.length).toBeLessThan(whole!.body.length);
  });
});

describe("embedText", () => {
  it("carries the title and heading with the body", () => {
    const s: Section = { addr: "", bundle: "", path: "", topic: "", title: "Skills", heading: "Tools", body: "The table below lists them." };
    const got = embedText(s);
    expect(got).toContain("Skills");
    expect(got).toContain("Tools");
    expect(got).toContain("table below");
  });
});
