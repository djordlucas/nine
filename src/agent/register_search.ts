// Port of internal/agent/register_search.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type * as ninectx from "../context/index.js";
import * as docindex from "../docindex/index.js";
import type { Embedder } from "../embed/embedder.js";
import { PromoteSearch, type Promotions } from "./promotions.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs, errMsg } from "./workspace.js";

/**
 * searchToolDefs are the definitions for the active, model-driven catalog
 * meta-tools. They complement the passive, once-per-turn relevance ranking the
 * context builder applies to tools (and the self-model assembler applies to
 * skills): when the task drifts mid-turn or the user asks what tools/skills
 * exist, the model can query the full catalog on demand rather than being
 * limited to the top-K selected against the opening query
 * (adr/tool-exposition.md). Each catalog has a query-driven search and a
 * query-free enumeration: tool_search/tool_list here, skill_search/skill_list
 * with the other skill tools in register_skills.go.
 */
const toolSearchDef: llm.ToolDef = {
  name: "tool_search",
  displayName: "Search Tools",
  description:
    "Semantically search the tools available to you by a natural-language query, returning the most relevant tool names, descriptions, and input schemas. Use this when the tools you can currently see do not fit the task — a relevant tool may exist that was not surfaced up front. Call the returned tool directly by its name.",
  input_schema: schema(
    `{"type":"object","required":["query"],"properties":{"query":{"type":"string","description":"What capability you are looking for"},"top_k":{"type":"integer","description":"Number of results (default 5)"}}}`,
  ),
};

/**
 * ToolSearchDeferredDef is tool_search as a deferred loop advertises it: the
 * load path for the tools its index lists (adr/deferred-tool-schemas.md §3.3).
 * A ranked loop keeps toolSearchDef, so the ranked arm's prompt is unchanged.
 */
export const ToolSearchDeferredDef: llm.ToolDef = {
  name: "tool_search",
  displayName: "Search Tools",
  description:
    "Load the full schema of tools listed under More tools, by name or toolkit, or find tools by what they do. Loaded tools stay available for the rest of the session.",
  input_schema: schema(
    `{"type":"object","properties":{"names":{"type":"array","items":{"type":"string"},"description":"Tool or toolkit names to load"},"query":{"type":"string","description":"What capability you are looking for"},"top_k":{"type":"integer","description":"Number of query results (default 3)"}}}`,
  ),
};

const toolListDef: llm.ToolDef = {
  name: "tool_list",
  displayName: "List Tools",
  description:
    "List every tool available to you, with names and descriptions. Use this when you need the whole catalog rather than the best matches for a keyword — for example when the user asks what you can do or which tools you have. Prefer tool_search when you are looking for a specific capability.",
  input_schema: schema(
    `{"type":"object","properties":{"include_schemas":{"type":"boolean","description":"Also return each tool's input schema (verbose; default false)"}}}`,
  ),
};

export const searchToolDefs: llm.ToolDef[] = [toolSearchDef, toolListDef];

/**
 * toolListEntry is one entry returned by tool_list. InputSchema is omitted
 * unless the caller asked for schemas, so the default listing stays compact
 * enough to survive the dispatcher's output cap on a large catalog.
 */
interface toolListEntry {
  name: string;
  description: string;
  input_schema?: unknown;
}

/**
 * RegisterToolList registers the tool_list handler: a query-free enumeration of
 * the loop's advertised (and therefore callable) tool set, the counterpart to
 * skill_list for the tool catalog. getTools is the same closure tool_search
 * ranks over, so the two agree on what "available" means — the advertised set,
 * which excludes registered-but-unadvertised tools such as gap_report. Unlike
 * tool_search it needs no embedder: enumeration does not rank.
 */
export function registerToolList(d: Dispatcher, getTools: (() => ninectx.ToolWithVector[]) | null): void {
  if (getTools === null) {
    return;
  }
  d.handlers["tool_list"] = (_signal, args) => {
    let req: { include_schemas?: boolean } = {};
    // An absent or empty argument object is a valid "list everything".
    if (args !== undefined && args !== null && args !== "") {
      const decoded = decodeArgs<{ include_schemas?: boolean }>(args);
      if (decoded === null) {
        throw new Error("tool_list: json: cannot unmarshal value into Go value of type struct");
      }
      req = decoded;
    }
    const tools = getTools();
    const out: toolListEntry[] = [];
    for (const tw of tools) {
      const e: toolListEntry = { name: tw.tool.name, description: tw.tool.description };
      if (req.include_schemas === true) {
        e.input_schema = tw.tool.input_schema;
      }
      out.push(e);
    }
    out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); // sort.SliceStable
    return JSON.stringify({ count: out.length, tools: out });
  };
}

/** toolSearchResult is one entry returned by tool_search. */
interface toolSearchResult {
  name: string;
  description: string;
  input_schema?: unknown;
  score: number;
}

/**
 * RegisterToolSearch registers the tool_search handler. getTools returns the
 * current loop's advertised (and therefore callable) tool set with per-tool
 * embedding vectors — the same set the context builder ranks — so search
 * results are always tools this loop is actually allowed to call. The search
 * meta-tools themselves are excluded from results. A null embedder disables
 * registration (there is nothing to rank against).
 */
export function registerToolSearch(
  d: Dispatcher,
  embedder: Embedder | null,
  getTools: (() => ninectx.ToolWithVector[]) | null,
): void {
  if (embedder === null || getTools === null) {
    return;
  }
  d.handlers["tool_search"] = async (signal, args) => {
    const req = decodeArgs<{ query: string; top_k?: number }>(args);
    if (req === null) {
      throw new Error("tool_search: json: cannot unmarshal value into Go value of type struct");
    }
    if ((req.query ?? "") === "") {
      throw new Error("tool_search: query is required");
    }
    let topK = req.top_k ?? 0;
    if (topK <= 0) {
      topK = 5;
    }
    let qvec: number[];
    try {
      qvec = await embedder.embed(signal, req.query!);
    } catch (err) {
      throw new Error(`embed: ${errMsg(err)}`, { cause: err });
    }

    const out: toolSearchResult[] = [];
    for (const tw of getTools()) {
      // Skip the search meta-tools themselves — the model already has them.
      if (tw.tool.name === "tool_search" || tw.tool.name === "skill_search") {
        continue;
      }
      let score = 0;
      if (qvec.length > 0 && (tw.vector ?? []).length > 0) {
        score = cosineSim(qvec, tw.vector!);
      }
      out.push({ name: tw.tool.name, description: tw.tool.description, input_schema: tw.tool.input_schema, score });
    }
    out.sort((a, b) => b.score - a.score); // sort.SliceStable, descending score
    const shown = out.length > topK ? out.slice(0, topK) : out;
    return JSON.stringify({ results: shown });
  };
}

/**
 * cosineSim returns the cosine similarity of two equal-length vectors, or 0 if
 * the lengths differ or either has zero magnitude. Mirrors the context
 * builder's ranking metric so tool_search orders results the same way the
 * passive tool selection does.
 */
function cosineSim(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) {
    return 0;
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  if (na === 0 || nb === 0) {
    return 0;
  }
  // Go returns float32(dot / (sqrt(na) * sqrt(nb))); round to float32 precision.
  return Math.fround(dot / (Math.sqrt(na) * Math.sqrt(nb)));
}

/**
 * RegisterDeferredToolSearch registers tool_search for a deferred loop. names
 * loads tools, or every tool of a toolkit, by exact name; query ranks the
 * catalog lexically (BM25), fused with the embedder's ranking when there is one,
 * so the load path never depends on an embedder. Every tool returned is
 * promoted, so from the loop's next request on the model calls it as a declared
 * tool. Results, like the ranked handler's, come only from getTools: the tools
 * this loop may call.
 */
export function registerDeferredToolSearch(
  d: Dispatcher,
  embedder: Embedder | null,
  getTools: (() => ninectx.ToolWithVector[]) | null,
  promotions: Promotions | null,
): void {
  if (getTools === null || promotions === null) {
    return;
  }
  d.handlers["tool_search"] = async (signal, args) => {
    let req: { names?: string[]; query?: string; top_k?: number } = {};
    if (args !== undefined && args !== null && args !== "") {
      const decoded = decodeArgs<{ names?: string[]; query?: string; top_k?: number }>(args);
      if (decoded === null) {
        throw new Error("tool_search: json: cannot unmarshal value into Go value of type struct");
      }
      req = decoded;
    }
    if ((req.names ?? []).length === 0 && (req.query ?? "") === "") {
      throw new Error("tool_search: give names to load or a query");
    }
    const tools = getTools();
    let found: ninectx.ToolWithVector[] = [];
    let notFound: string[] = [];
    if ((req.names ?? []).length > 0) {
      [found, notFound] = toolsByName(tools, req.names!);
    } else {
      // Fewer than the ranked handler's 5: every result is promoted, and
      // each costs its schema on every request until demoted.
      let topK = req.top_k ?? 0;
      if (topK <= 0) {
        topK = 3;
      }
      found = await rankTools(signal, embedder, tools, req.query!, topK);
    }
    const out: toolSearchResult[] = [];
    const names: string[] = [];
    for (const tw of found) {
      out.push({ name: tw.tool.name, description: tw.tool.description, input_schema: tw.tool.input_schema, score: 0 });
      names.push(tw.tool.name);
    }
    await promotions.promote(names, PromoteSearch);
    const res: Record<string, unknown> = { results: out };
    if (notFound.length > 0) {
      res["not_found"] = notFound;
    }
    return JSON.stringify(res);
  };
}

/**
 * toolsByName resolves names against tools: a tool's own name, or a toolkit's,
 * which stands for each of its tools. The catalog meta-tools are never results.
 */
function toolsByName(
  tools: ninectx.ToolWithVector[],
  names: string[],
): [found: ninectx.ToolWithVector[], notFound: string[]] {
  const seen = new Set<string>();
  const found: ninectx.ToolWithVector[] = [];
  const notFound: string[] = [];
  for (const n of names) {
    let matched = false;
    for (const tw of tools) {
      if (tw.tool.name !== n && tw.toolkit !== n) {
        continue;
      }
      matched = true;
      if (!seen.has(tw.tool.name) && !isSearchMeta(tw.tool.name)) {
        seen.add(tw.tool.name);
        found.push(tw);
      }
    }
    if (!matched) {
      notFound.push(n);
    }
  }
  return [found, notFound];
}

/**
 * rankTools returns the topK tools best matching query: BM25 over each tool's
 * name, toolkit and description, fused by reciprocal rank with cosine
 * similarity when an embedder is configured.
 */
async function rankTools(
  signal: AbortSignal | undefined,
  embedder: Embedder | null,
  tools: ninectx.ToolWithVector[],
  query: string,
  topK: number,
): Promise<ninectx.ToolWithVector[]> {
  const byName = new Map<string, ninectx.ToolWithVector>();
  const secs: docindex.Section[] = [];
  for (const tw of tools) {
    if (isSearchMeta(tw.tool.name)) {
      continue;
    }
    byName.set(tw.tool.name, tw);
    secs.push({ addr: tw.tool.name, bundle: "", path: "", topic: "", title: tw.toolkit ?? "", body: tw.tool.description } as docindex.Section);
  }
  const lists: string[][] = [docindex.newLexical(secs).rank(query) ?? []];
  if (embedder !== null) {
    let qvec: number[] | null = null;
    try {
      qvec = await embedder.embed(signal, query);
    } catch {
      qvec = null;
    }
    if (qvec !== null && qvec.length > 0) {
      const vs: { name: string; score: number }[] = [];
      for (const [name, tw] of byName) {
        if ((tw.vector ?? []).length > 0) {
          vs.push({ name, score: cosineSim(qvec, tw.vector!) });
        }
      }
      vs.sort((a, b) => (a.score !== b.score ? b.score - a.score : a.name < b.name ? -1 : 1));
      const vec: string[] = vs.map((v) => v.name);
      lists.push(vec);
    }
  }
  let ranked = docindex.fuseRRF(docindex.RRFK, ...lists);
  if (ranked.length > topK) {
    ranked = ranked.slice(0, topK);
  }
  const out: ninectx.ToolWithVector[] = [];
  for (const n of ranked) {
    const tw = byName.get(n);
    if (tw !== undefined) {
      out.push(tw);
    }
  }
  return out;
}

/** isSearchMeta reports the catalog search tools, which the model already has. */
function isSearchMeta(name: string): boolean {
  return name === "tool_search" || name === "skill_search";
}
