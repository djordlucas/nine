// Port of internal/agent/register_docs.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { Embedder } from "../embed/embedder.js";
import type { Store } from "../memory/db.js";
import { DocsNamespace } from "../memory/vectors.js";
import * as docindex from "../docindex/index.js";
import { log } from "../util/logger.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs, errMsg } from "./workspace.js";

/**
 * docsToolDefs expose Nine's own manual — the docs/ and spec/ trees compiled
 * into the binary — as a retrieval surface rather than as context. The pair is
 * deliberate: doc_search returns addresses and snippets, doc_read exchanges one
 * address for exact text. Nothing from the manual enters a turn unless the model
 * asks for it, which is what makes it affordable to ship documentation Nine can
 * consult on every question about itself.
 */
const docSearchDef: llm.ToolDef = {
  name: "doc_search",
  displayName: "Search Docs",
  description:
    "Semantically search Nine's own bundled documentation and specification by a natural-language query, returning the most relevant section addresses with snippets. Use this whenever a question is about how Nine itself works — its architecture, configuration, tools, wire protocol, or terminology — before answering from memory. Then doc_read the address for the exact text.",
  input_schema: schema(
    `{"type":"object","required":["query"],"properties":{"query":{"type":"string","description":"What you want to know about Nine"},"top_k":{"type":"integer","description":"Number of results (default 5)"},"bundle":{"type":"string","enum":["docs","spec"],"description":"Restrict to the user documentation or the specification; omit to search both"}}}`,
  ),
};

const docReadDef: llm.ToolDef = {
  name: "doc_read",
  displayName: "Read Doc",
  description:
    "Read a section or a whole document from Nine's bundled documentation and specification. Accepts an address from doc_search (\"docs/skills.md#tools\"), a topic name (\"agent-loop\"), or a bundle path (\"spec/contracts/wire-protocol\"). Quote what you find rather than paraphrasing when the answer turns on exact behavior: these documents are the source of truth, and a wrong reference is a bug worth reporting.",
  input_schema: schema(
    `{"type":"object","required":["ref"],"properties":{"ref":{"type":"string","description":"Section address, topic name, or bundle path"}}}`,
  ),
};

export const docsToolDefs: llm.ToolDef[] = [docSearchDef, docReadDef];

/**
 * docSnippetBytes caps the preview carried by each doc_search hit. It is sized
 * to settle relevance ("is this the section I want?") and nothing more — the
 * full text is one doc_read away, so a generous snippet would just be the
 * context bloat this tool pair exists to avoid.
 */
const docSnippetBytes = 320;

/** docHit is one doc_search result: an address to read next, plus enough context to choose between them without reading any. */
interface docHit {
  addr: string;
  title: string;
  heading?: string;
  snippet: string;
  score: number;
}

/**
 * RegisterDocTools registers the doc_search/doc_read handlers. Neither requires
 * an embedder, which is what sets this pair apart from tool_search and
 * skill_search: those rank catalogs that exist only in the store, whereas the
 * documentation is compiled into the binary and can be ranked lexically with no
 * outside help. A store and embedder, when present, add the vector half.
 */
export function registerDocTools(d: Dispatcher, store: Store | null, embedder: Embedder | null): void {
  d.handlers["doc_read"] = async (_signal, args) => {
    const req = decodeArgs<{ ref: string }>(args);
    if (req === null) {
      throw new Error("doc_read: json: cannot unmarshal value into Go value of type struct");
    }
    if ((req.ref ?? "") === "") {
      throw new Error("doc_read: ref is required");
    }
    let sec: docindex.Section;
    let found: boolean;
    try {
      [sec, found] = await docindex.fetch(req.ref!);
    } catch (err) {
      throw new Error(`doc_read: ${errMsg(err)}`, { cause: err });
    }
    if (!found) {
      // The catalog is small enough to hand back with the error, so a
      // wrong guess resolves itself instead of costing another call.
      const topics = await docindex.topicLines();
      throw new Error(`doc_read: no bundled document matches ${JSON.stringify(req.ref!)}; available topics:\n${topics.join("\n")}`);
    }
    // Markdown, not JSON: a whole document can exceed the dispatcher's
    // output cap, and a truncated JSON object is unparseable where
    // truncated Markdown is merely short. It also avoids escaping every
    // newline in a document that is mostly newlines. The address header
    // keeps the result self-identifying so a later citation stays accurate.
    let b = sec.addr;
    if (sec.title !== "") {
      b += " — " + sec.title;
    }
    if (sec.heading !== undefined && sec.heading !== "") {
      b += " § " + sec.heading;
    }
    b += "\n\n" + sec.body;
    return b;
  };

  d.handlers["doc_search"] = async (_signal, args) => {
    const req = decodeArgs<{ query: string; top_k?: number; bundle?: string }>(args);
    if (req === null) {
      throw new Error("doc_search: json: cannot unmarshal value into Go value of type struct");
    }
    if ((req.query ?? "") === "") {
      throw new Error("doc_search: query is required");
    }
    let topK = req.top_k ?? 0;
    if (topK <= 0) {
      topK = 5;
    }
    // Two retrievers, fused. The vector side catches phrasing the documents
    // do not use literally; the lexical side supplies the inverse document
    // frequency the default embedder lacks. They fail differently, which is
    // the point — see docindex.Lexical.
    //
    // Either may be absent, and neither is required: a daemon with no
    // embedder configured still searches lexically, and a lexical index that
    // fails to build still searches by vector. Both are over-fetched, since
    // the bundle filter and the fusion below reorder and thin the candidate
    // list.
    const pool = topK * docCandidateFactor;
    const vectorRanked: string[] = [];
    const score = new Map<string, number>();
    if (embedder !== null && store !== null) {
      // A ranking failure here degrades to lexical-only rather than
      // failing the search: half a result list beats none, and the caller
      // asked a question about the docs, not about the embedder.
      let vec: number[] | null = null;
      try {
        vec = await embedder.embed(undefined, req.query!);
      } catch (err) {
        log.warn("doc_search: embedding failed, falling back to lexical ranking", "err", err);
      }
      if (vec !== null) {
        let results = null;
        try {
          results = store.vectorQuery(DocsNamespace, vec, pool);
        } catch (err) {
          log.warn("doc_search: vector query failed, falling back to lexical ranking", "err", err);
        }
        if (results !== null) {
          for (const r of results) {
            vectorRanked.push(r.key);
            score.set(r.key, r.score);
          }
        }
      }
    }

    let lexicalRanked: string[] | null = null;
    const [lex, lexErr] = await docindex.lexicalIndex();
    if (lexErr !== null || lex === null) {
      log.warn("doc_search: lexical index unavailable", "err", lexErr);
    } else {
      lexicalRanked = lex.rank(req.query!) ?? [];
      if (lexicalRanked.length > pool) {
        lexicalRanked = lexicalRanked.slice(0, pool);
      }
    }

    const ranked = docindex.fuseRRF(docindex.RRFK, vectorRanked, lexicalRanked ?? []);

    const hits: docHit[] = [];
    for (const addr of ranked) {
      if (hits.length >= topK) {
        break;
      }
      if ((req.bundle ?? "") !== "" && !addr.startsWith(req.bundle + "/")) {
        continue;
      }
      // An address that no longer resolves means the index outran the
      // binary; skip it rather than pointing the model at nothing.
      let sec: docindex.Section | null = null;
      let found = false;
      try {
        [sec, found] = await docindex.fetch(addr);
      } catch {
        continue;
      }
      if (sec === null || !found) {
        continue;
      }
      hits.push({
        addr: sec.addr,
        title: sec.title,
        heading: sec.heading,
        snippet: snippet(sec.body, docSnippetBytes),
        // The cosine score, reported for what it is. Rank fusion has no
        // meaningful score of its own, and inventing one would suggest a
        // calibration that does not exist. A section the lexical side
        // found but the vector side did not reports 0.
        score: score.get(addr) ?? 0,
      });
    }
    return JSON.stringify({ count: hits.length, results: hits });
  };
}

/**
 * docCandidateFactor widens each retriever's result list beyond the requested
 * count, giving the bundle filter and the rank fusion room to reorder.
 *
 * Fusion is only as good as the pools it draws from: a document ranked 25th by
 * cosine and 2nd lexically can only be rescued if the vector pool reaches 25
 * deep. Sweeping this against the labelled query set, top-5 accuracy climbed
 * from 25/30 at ×6 to 27/30 at ×20 and stopped improving after — past that the
 * extra candidates are noise that fusion has to sort back out.
 */
const docCandidateFactor = 20;

/**
 * snippet truncates s to at most n bytes on a rune boundary, marking the cut so
 * the model can tell a preview from a complete section.
 */
function snippet(s: string, n: number): string {
  s = s.trim();
  const b = Buffer.from(s, "utf8");
  if (b.length <= n) {
    return s;
  }
  let cut = n;
  while (cut > 0 && (b[cut]! & 0xc0) === 0x80) {
    cut--;
  }
  // Prefer the last word boundary so the preview does not end mid-token.
  const head = b.subarray(0, cut).toString("utf8");
  const i = Math.max(head.lastIndexOf(" "), head.lastIndexOf("\n"), head.lastIndexOf("\t"));
  const trimmed = i > n / 2 ? head.slice(0, i) : head;
  return trimmed.trim() + "…";
}
