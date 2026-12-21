import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerDocTools } from "./register_docs.js";
import { open as openStore, type Store } from "../memory/db.js";
import "../memory/vectors.js";
import { DocsNamespace } from "../memory/vectors.js";
import { sections, fetch, embedText, type Section } from "../docindex/docindex.js";
import { embedderFunc, type Embedder } from "../embed/embedder.js";

const stores: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
async function newTestStore(): Promise<Store> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-doctools-"));
  dirs.push(dir);
  const store = await openStore(path.join(dir, "test.db"));
  stores.push(store);
  return store;
}

// docTestEmbedder maps text to a crude bag-of-characters vector. It is not
// semantic, but it is deterministic and gives similar strings similar
// vectors — enough for the handler tests, which check plumbing rather than
// ranking quality.
function docTestEmbedder(): Embedder {
  return embedderFunc(async (_signal, text: string) => {
    const vec = new Array<number>(26).fill(0);
    for (const ch of text.toLowerCase()) {
      const c = ch.codePointAt(0)!;
      if (c >= 97 && c <= 122) vec[c - 97]!++;
    }
    return vec;
  });
}

// docDispatcher wires the doc tools over a real store, indexing the bundled
// corpus with a deterministic stand-in embedder so doc_search has something
// to rank without depending on a live embedding provider.
async function docDispatcher(): Promise<{ d: Dispatcher; store: Store }> {
  const store = await newTestStore();
  const d = new Dispatcher();
  registerDocTools(d, store, docTestEmbedder());
  return { d, store };
}

// indexDocs puts the real bundled sections into the docs namespace.
async function indexDocs(store: Store): Promise<Section[]> {
  const secs = await sections();
  const e = docTestEmbedder();
  for (const s of secs) {
    const vec = await e.embed(undefined, embedText(s));
    store.vectorStore(DocsNamespace + ":" + s.addr, DocsNamespace, s.addr, vec);
  }
  return secs;
}

// truncateForLog keeps a failure message readable when the body is a whole
// document.
function truncateForLog(s: string): string {
  return s.length > 200 ? s.slice(0, 200) + "…" : s;
}

describe("doc_read", () => {
  // The plain "read me this topic" path, by the short name a user or the CLI
  // would use. The result is Markdown behind an address header, so it
  // survives the dispatcher's output cap: a document large enough to be
  // truncated still reads as a document.
  it("reads a whole document by topic name", async () => {
    const { d } = await docDispatcher();
    const res = await d.dispatch(undefined, "doc_read", { ref: "glossary" });
    const i = res.output.indexOf("\n\n");
    expect(i).toBeGreaterThan(0); // has an address header
    const header = res.output.slice(0, i);
    const body = res.output.slice(i + 2);
    expect(header.startsWith("docs/glossary.md")).toBe(true);
    expect(body).toContain("# Glossary");
  });

  // The context-economy property: reading an address returns that section,
  // not the document that contains it.
  it("reads a single section, not its whole document", async () => {
    const { d } = await docDispatcher();
    const secs = await sections();
    const target = secs.find((s) => s.heading !== "" && s.body.length > 300)!;

    const res = await d.dispatch(undefined, "doc_read", { ref: target.addr });
    const i = res.output.indexOf("\n\n");
    expect(i).toBeGreaterThan(0);
    const header = res.output.slice(0, i);
    const body = res.output.slice(i + 2);
    expect(header.startsWith(target.addr)).toBe(true);
    expect(body).toBe(target.body);

    const [whole] = await fetch(target.bundle + "/" + target.path);
    expect(body.length).toBeLessThan(whole.body.length);
  });

  // A wrong guess answers itself: the error carries the catalog, so
  // recovering costs no extra tool call.
  it("lists the catalog for an unknown ref", async () => {
    const { d } = await docDispatcher();
    const err = await d.dispatch(undefined, "doc_read", { ref: "how-nine-works" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    const msg = (err as Error).message;
    expect(msg).toContain("docs/glossary");
    expect(msg).toContain("spec/overview");
  });
});

interface searchOut {
  count: number;
  results: Array<{ addr: string; title: string; snippet: string }>;
}

describe("doc_search", () => {
  // The contract between the two tools: every address doc_search hands back
  // must be one doc_read accepts.
  it("returns readable addresses", async () => {
    const { d, store } = await docDispatcher();
    await indexDocs(store);

    const res = await d.dispatch(undefined, "doc_search", {
      query: "how does the daemon route a turn to a worker",
      top_k: 5,
    });
    const out = JSON.parse(res.output) as searchOut;
    expect(out.count).toBeGreaterThan(0);
    expect(out.results).toHaveLength(out.count);
    for (const hit of out.results) {
      expect(hit.snippet).not.toBe("");
      expect(hit.title).not.toBe("");
      expect(hit.snippet.length).toBeLessThanOrEqual(400); // a preview
      await expect(d.dispatch(undefined, "doc_read", { ref: hit.addr })).resolves.toBeTruthy();
    }
  });

  // The filter still fills top_k rather than returning short because the
  // unfiltered ranking happened to favour one bundle.
  it("filters by bundle and still fills top_k", async () => {
    const { d, store } = await docDispatcher();
    await indexDocs(store);

    for (const bundle of ["docs", "spec"]) {
      const res = await d.dispatch(undefined, "doc_search", {
        query: "agent loop tool calls",
        top_k: 3,
        bundle,
      });
      const out = JSON.parse(res.output) as searchOut;
      expect(out.results).toHaveLength(3);
      for (const hit of out.results) {
        expect(hit.addr.startsWith(bundle + "/"), bundle).toBe(true);
      }
    }
  });

  // What sets this pair apart from the other *_search tools: the
  // documentation is compiled into the binary, so it can be ranked lexically
  // with no embedder, no store, and no index. A deployment running
  // `provider = "none"` still gets a searchable manual.
  it("works without an embedder", async () => {
    const d = new Dispatcher();
    registerDocTools(d, null, null);

    const res = await d.dispatch(undefined, "doc_search", {
      query: "how are skills stored and retrieved",
      top_k: 5,
    });
    const out = JSON.parse(res.output) as searchOut;
    expect(out.count).toBeGreaterThan(0);
    expect(out.results.some((h) => h.addr.includes("skills"))).toBe(true);
    await expect(d.dispatch(undefined, "doc_read", { ref: "glossary" })).resolves.toBeTruthy();
  });

  // The other half of R-DOC.5's degradation rule: a failing embedder must not
  // fail the search, since the caller asked a question about the
  // documentation, not about the embedder.
  it("degrades to lexical when the embedder fails", async () => {
    const store = await newTestStore();
    const d = new Dispatcher();
    const broken = embedderFunc(async () => {
      throw new Error("embedder unavailable");
    });
    registerDocTools(d, store, broken);

    const res = await d.dispatch(undefined, "doc_search", {
      query: "how are skills stored and retrieved",
    });
    expect(res.output).toContain("skills");
  });

  // Index/binary drift: an address left over from an older corpus must be
  // dropped rather than handed to the model as a section it can read.
  it("skips stale addresses", async () => {
    const { d, store } = await docDispatcher();
    await indexDocs(store);
    const stale = "docs/removed-topic.md#gone";
    const vec = await docTestEmbedder().embed(undefined, "daemon worker turn routing");
    store.vectorStore(DocsNamespace + ":" + stale, DocsNamespace, stale, vec);

    const res = await d.dispatch(undefined, "doc_search", {
      query: "daemon worker turn routing",
      top_k: 10,
    });
    expect(res.output).not.toContain(stale);
  });
});
