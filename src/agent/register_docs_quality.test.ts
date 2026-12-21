import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerDocTools } from "./register_docs.js";
import { open as openStore, type Store } from "../memory/db.js";
import "../memory/vectors.js";
import { DocsNamespace } from "../memory/vectors.js";
import { sections, embedText } from "../docindex/docindex.js";
import { build } from "../embed/embedder.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// docRetrievalCases are questions a user would plausibly ask about Nine, each
// labelled with a substring of the document that ought to answer it. They
// are deliberately phrased as questions rather than keyword queries, since
// that is what actually reaches doc_search.
const docRetrievalCases: Array<[string, string]> = [
  ["what does context_budget control", "context-builder"],
  ["how does a turn reach a worker", "agent-worker"],
  ["what happens when a tool result is too large", "tool-output"],
  ["how are skills stored and retrieved", "skills"],
  ["what roles can delegate to sub agents", "roles"],
  ["what is the wire protocol between cli and daemon", "wire-protocol"],
  ["how does nine replay a session deterministically", "replay"],
  ["what happens on daemon restart to active sessions", "daemon"],
  ["how does the browser plugin take a screenshot", "browser"],
  ["what is a process session", "processes"],
  // Cases the default embedder gets wrong or nearly wrong, kept
  // deliberately: a suite pruned to what already passes cannot show an
  // improvement, and these are the failure mode worth watching — a
  // vocabulary-dense reference table outranking the section actually about
  // the subject.
  ["difference between a goal and a workflow", "workflow"],
  ["how do I add a custom plugin", "plugins"],
  ["how do I approve a dangerous tool call", "hitl"],
  ["how do I configure the database connection", "configuration"],
  ["how do I schedule a recurring background agent", "scheduling"],
  ["how are tools selected for a turn", "tool-selection"],
  ["how do I install nine", "installation"],
  ["how does nine decide whether to think before acting", "thinking"],
  ["how do plugins communicate over http", "http-transport"],
  ["what environment variables does a plugin receive", "plugin-capabilities"],
  ["how do I run everything in a single docker container", "single-container"],
  ["what is the append only event journal", "event-journal"],
  ["how do I subscribe to journal events", "event-journal"],
  ["how do I declare a standing agent in configuration", "predefined-agents"],
  ["can nine modify its own source code", "self-modification"],
  ["how are evals run against recorded replays", "evals"],
  ["what version numbering scheme does nine use", "versioning"],
  ["how does the supervisor detect a stalled session", "supervisor"],
  ["what is stored in a checkpoint", "checkpoint"],
];

// Regression floors: how many of the cases above must place the right
// document in the top 3, and in the top 5. They are floors, not targets — the
// default keyword embedder is term frequency with no IDF, so perfect ranking
// is not on offer, and a real embedding model scores higher. The point is
// that a change to chunking, indexing, or fusion cannot quietly make
// retrieval worse. Top 5 is the number that matters most in practice, since
// that is what doc_search returns by default. The floors sit a couple below
// the measured values, because editing the bundled docs shifts these
// without any code regression.
const docRetrievalFloorTop3 = 22;
const docRetrievalFloorTop5 = 25;

// Measures end-to-end retrieval through the real tool, over the real corpus,
// with the default embedder.
describe("doc_search retrieval quality", () => {
  it("holds the regression floors", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-docq-"));
    dirs.push(dir);
    const store = await openStore(path.join(dir, "test.db"));
    const e = build("keyword", "", "")!;
    const secs = await sections();
    for (const s of secs) {
      const vec = await e.embed(undefined, embedText(s));
      store.vectorStore(DocsNamespace + ":" + s.addr, DocsNamespace, s.addr, vec);
    }
    const d = new Dispatcher();
    registerDocTools(d, store, e);

    let top3 = 0;
    let top5 = 0;
    for (const [query, want] of docRetrievalCases) {
      const res = await d.dispatch(undefined, "doc_search", { query, top_k: 5 });
      const out = JSON.parse(res.output) as { results: Array<{ addr: string }> };
      const rank = out.results.findIndex((h) => h.addr.includes(want));
      if (rank < 0) {
        continue; // a miss; counted by neither floor
      } else if (rank < 3) {
        top3++;
        top5++;
      } else {
        top5++;
      }
    }
    const n = docRetrievalCases.length;
    expect(top3, `retrieval regressed: ${top3}/${n} in top 3`).toBeGreaterThanOrEqual(docRetrievalFloorTop3);
    expect(top5, `retrieval regressed: ${top5}/${n} in top 5`).toBeGreaterThanOrEqual(docRetrievalFloorTop5);
  });
});
