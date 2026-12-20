/**
 * Tool exposition modes (port of nine/internal/context/deferred.go;
 * adr/deferred-tool-schemas.md). Ranked advertises the
 * pinned tools and the best-ranked rest with full schemas; deferred advertises a
 * small resident set plus the tools the loop has loaded, and lists every other
 * tool by name in a system-prompt index; hybrid is deferred plus the few indexed
 * tools that rank best against the turn's request.
 */
import type * as llm from "../llm/index.js";

import { cosineSim, toolTokens, type ToolWithVector } from "./builder.js";

export const ExpositionRanked = "ranked";
export const ExpositionDeferred = "deferred";
export const ExpositionHybrid = "hybrid";

/**
 * DefaultHybridPicks is how many tools a hybrid loop picks when
 * [context] hybrid_picks is unset.
 */
export const DefaultHybridPicks = 3;

/**
 * defers reports whether mode lists tools in an index rather than dropping
 * them: deferred and hybrid.
 */
export function defers(mode: string): boolean {
  return mode === ExpositionDeferred || mode === ExpositionHybrid;
}

/**
 * SmallCatalogTokens is the catalog size, in estimated tokens, at or below which
 * a deferred loop advertises every tool and renders no index: deferring a catalog
 * that already fits saves nothing and costs a load round trip (§3.1). It is the
 * §7.5 gate on the interactive orchestrator's tool block.
 */
export const SmallCatalogTokens = 2500;

// catalogTools are the meta-tools that only exist to find deferred tools. A
// small catalog has nothing deferred, so it advertises neither.
const catalogTools = new Set<string>(["tool_search", "tool_list"]);

/** IndexHeading opens the tool index section of the system prompt. */
export const IndexHeading = "## More tools";

const indexIntro = "Call any of these by name. Load the full schema first with\n" +
  "tool_search(names=[...]) if you are unsure of the arguments.";

/** DeferToolsResult is the named return values of deferTools. */
export interface DeferToolsResult {
  advertised: llm.ToolDef[] | undefined;
  indexed: string[] | undefined;
  picked: string[] | undefined;
  index: string;
}

/**
 * deferTools splits tools into the ones advertised with a schema — resident
 * first, in catalog order, then promoted, in promotion order, then the picks —
 * and the rest, which it returns by name and renders as the index text. The
 * picks are the picks best-ranked of the others against pickVecs, in rank
 * order; with no vector, or picks 0, there are none.
 */
export function deferTools(
  tools: ToolWithVector[],
  resident: string[] | undefined,
  promoted: string[] | undefined,
  pickVecs: (number[] | undefined)[],
  picks: number,
): DeferToolsResult {
  let total = 0;
  for (const tw of tools) {
    if (!catalogTools.has(tw.tool.name)) {
      total += toolTokens(tw.tool);
    }
  }
  if (total <= SmallCatalogTokens) {
    let advertised: llm.ToolDef[] | undefined;
    for (const tw of tools) {
      if (!catalogTools.has(tw.tool.name)) {
        advertised = advertised ?? [];
        advertised.push(tw.tool);
      }
    }
    return { advertised, indexed: undefined, picked: undefined, index: "" };
  }

  const isResident = new Set<string>(resident ?? []);
  const byName = new Map<string, ToolWithVector>();
  for (const tw of tools) {
    byName.set(tw.tool.name, tw);
  }
  const shown = new Set<string>();
  let advertised: llm.ToolDef[] | undefined;
  for (const tw of tools) {
    if (isResident.has(tw.tool.name)) {
      advertised = advertised ?? [];
      advertised.push(tw.tool);
      shown.add(tw.tool.name);
    }
  }
  for (const n of promoted ?? []) {
    const tw = byName.get(n);
    if (tw !== undefined && !shown.has(n)) {
      advertised = advertised ?? [];
      advertised.push(tw.tool);
      shown.add(n);
    }
  }

  let picked: string[] | undefined;
  for (const tw of pickTools(tools, shown, pickVecs, picks) ?? []) {
    advertised = advertised ?? [];
    advertised.push(tw.tool);
    picked = picked ?? [];
    picked.push(tw.tool.name);
    shown.add(tw.tool.name);
  }

  let rest: ToolWithVector[] | undefined;
  let indexed: string[] | undefined;
  for (const tw of tools) {
    if (!shown.has(tw.tool.name)) {
      rest = rest ?? [];
      rest.push(tw);
      indexed = indexed ?? [];
      indexed.push(tw.tool.name);
    }
  }
  return { advertised, indexed, picked, index: renderIndex(rest ?? []) };
}

/**
 * pickTools returns up to k of the tools not yet shown, best-ranked against
 * vecs, skipping tools with no vector and the catalog meta-tools. A tool's
 * score is its best cosine similarity to any of vecs, so a tool that fits the
 * request or the latest tool results ranks high either way. It is the ranked
 * mode's selection, applied to what deferral would otherwise only index.
 */
export function pickTools(
  tools: ToolWithVector[],
  shown: Set<string>,
  vecs: (number[] | undefined)[],
  k: number,
): ToolWithVector[] | undefined {
  // slices.DeleteFunc(slices.Clone(vecs), len == 0): drop the empty vectors.
  const vs = (vecs ?? []).filter((v): v is number[] => v !== undefined && v.length > 0);
  if (k <= 0 || vs.length === 0) {
    return undefined;
  }
  interface scored {
    tw: ToolWithVector;
    score: number;
  }
  const cs: scored[] = [];
  for (const tw of tools) {
    if (shown.has(tw.tool.name) || catalogTools.has(tw.tool.name) || (tw.vector?.length ?? 0) === 0) {
      continue;
    }
    let best = -2; // float32(-2)
    for (const v of vs) {
      best = Math.max(best, cosineSim(v, tw.vector!));
    }
    cs.push({ tw, score: best });
  }
  // slices.SortStableFunc(cs, cmp.Compare(b.score, a.score)): descending score, stable.
  cs.sort((a, b) => (b.score < a.score ? -1 : b.score > a.score ? 1 : 0));
  return cs.slice(0, Math.min(k, cs.length)).map((c) => c.tw);
}

/**
 * renderIndex lists tools by toolkit, one line per toolkit. Toolkits appear in
 * the order their first tool does in the catalog, and tools in catalog order,
 * so the index is identical turn to turn for a given catalog and stays in the
 * reusable prefix. A tool's gloss, when it has one, follows its name.
 */
export function renderIndex(tools: ToolWithVector[]): string {
  if (tools.length === 0) {
    return "";
  }
  const order: string[] = [];
  const lines = new Map<string, string[]>();
  for (const tw of tools) {
    let kit = tw.toolkit ?? "";
    if (kit === "") {
      kit = "other";
    }
    if (!lines.has(kit)) {
      order.push(kit);
      lines.set(kit, []);
    }
    let entry = tw.tool.name;
    if (tw.gloss !== undefined && tw.gloss !== "") {
      entry += " (" + tw.gloss + ")";
    }
    lines.get(kit)!.push(entry);
  }
  let b = IndexHeading + "\n" + indexIntro + "\n";
  for (const kit of order) {
    b += "\n" + kit + ": " + lines.get(kit)!.join(", ");
  }
  return b;
}
