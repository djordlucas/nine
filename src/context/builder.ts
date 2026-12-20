/**
 * Context assembly (port of nine/internal/context/builder.go): assembles
 * llm.Request values from conversation state within a token budget, using
 * priority-based trimming and embedding-based tool selection.
 */
import { Buffer } from "node:buffer";
import { rawSchemaText } from "../plugin/contract.js";
import { goMarshal } from "../mcp/mcp.js";

import type * as llm from "../llm/index.js";

import { observe as observeCalibration, scale as calibrationScale, type Calibration } from "./calibration.js";
import { SummaryShare } from "./compact.js";
import { DefaultHybridPicks, ExpositionHybrid, defers, deferTools } from "./deferred.js";
import type { Report } from "./report.js";

// --------- public types ---------

/** Config controls context assembly. Internal struct, so fields are camelCase. */
export interface Config {
  budget?: number; // total token budget for the assembled turn
  toolTopN?: number; // max non-always-include tools to add (0 → 20)
  extrasBudget?: number; // min remaining tokens required to include extras (0 → 200)
  alwaysTools?: string[]; // tool names always included regardless of relevance

  // exposition is ExpositionRanked (the default, also for ""),
  // ExpositionDeferred or ExpositionHybrid. Deferred advertises Resident and
  // the input's Promoted tools and lists the rest in an index
  // (adr/deferred-tool-schemas.md); hybrid also advertises Picks of the rest.
  exposition?: string;
  // resident names the tools a deferred or hybrid loop always advertises.
  resident?: string[];
  // picks is how many of the tools a hybrid loop would only index it also
  // advertises, best-ranked against the turn's query. 0 is
  // DefaultHybridPicks. Ignored unless hybrid.
  picks?: number;
  // calibration, when set, scales the estimate to what the provider counts:
  // the budget is spent in calibrated tokens, and the usage the builder
  // reports is calibrated too.
  calibration?: Calibration | null;
}

/** ToolWithVector is a tool definition paired with its embedding for ranking. */
export interface ToolWithVector {
  tool: llm.ToolDef;
  vector?: number[]; // undefined → score 0 (no embedding available)
  // toolkit groups the tool in the deferred index and names it for a
  // tool_search load: "workspace", "memory", "mcp/<server>", …
  toolkit?: string;
  // gloss follows the tool's name in the index when the name alone does not
  // say what the tool does.
  gloss?: string;
}

/**
 * ScratchpadEntry is one iteration of the ReAct loop. It crosses the wire in the
 * loop's ConversationState checkpoint (json:"scratchpad"), so the property names
 * are the Go json keys verbatim: "Thought"/"ToolName"/"ToolCallID" (no tags) and
 * "tool_args" (tagged, omitempty).
 */
export interface ScratchpadEntry {
  Thought: string;
  ToolName: string; // empty when no tool was called
  ToolCallID: string;
  tool_args?: unknown; // Go json.RawMessage with json:"tool_args,omitempty" → parsed JSON value
  Observation: string;
}

/** BuildInput is the full state the builder uses to assemble one LLM turn. */
export interface BuildInput {
  systemCore?: string; // priority 1: never trimmed
  systemExtras?: string; // priority 5: dropped when budget is tight
  systemSelf?: string; // priority 2.5: self-model, capped at 600 tokens
  // systemEnrichment is out-of-band pull-surfaced context (a related prior
  // session; adr/reactive-events.md §5). Priority 2.6: capped small and
  // dropped when budget is tight, so enrichment never crowds out the turn.
  systemEnrichment?: string;
  // systemSummary is the compaction summary of the conversation's folded
  // older part (adr/context-compaction.md), empty when the loop runs in
  // trim mode or has never compacted. Priority 2.7: capped at a small
  // share of the window, dropped only when the budget is extremely tight.
  systemSummary?: string;
  tools?: ToolWithVector[]; // priority 2: relevance-filtered
  queryVector?: number[]; // embedding of the current query; undefined → no ranking
  // resultVector embeds the turn's latest tool results. Hybrid picks rank
  // on the better of it and QueryVector, so a task the model learns from a
  // tool result gets its tools within the turn. undefined → QueryVector alone.
  resultVector?: number[];
  history?: llm.Message[]; // priority 3: rolling window, oldest dropped
  scratchpad?: ScratchpadEntry[]; // priority 4: oldest entries dropped first

  // systemPlan is the advisory request-analysis produced by the no-tool plan pass.
  // Priority 4.5 - capped and dropped when budget is tight and it yields to scratchpad entries.
  // A weak model's plan must never crowd out the actual tool observations.
  systemPlan?: string;
  // queuedMessagesCount is the number of queued messages for this session.
  // When > 0, a system message is added to inform the model about queued messages.
  queuedMessagesCount?: number;
  // promoted are the tools a deferred loop has loaded, in promotion order.
  // They are advertised after the resident set. Ignored when ranked.
  promoted?: string[];
}

/** Builder assembles llm.Request values within a token budget. */
export class Builder {
  private readonly cfg: Config;

  constructor(cfg: Config) {
    this.cfg = cfg;
  }

  /** build assembles an llm.Request, respecting the token budget. */
  build(input: BuildInput): llm.Request {
    const [req] = this.buildWithUsage(input);
    return req;
  }

  /** buildWithUsage is like build but also returns the number of tokens consumed. */
  buildWithUsage(input: BuildInput): [llm.Request, number] {
    const [req, used] = this.assemble(input, false);
    return [req, used];
  }

  /** buildForCall is like buildWithUsage but also returns the request's Exposure. */
  buildForCall(input: BuildInput): [llm.Request, number, Exposure] {
    const [req, used, rep] = this.assemble(input, false);
    return [req, used, { indexed: rep.indexed, indexTokens: rep.index_tokens ?? 0, picked: rep.picked }];
  }

  /**
   * buildReport assembles the context exactly as buildWithUsage does, but records a
   * per-section token breakdown alongside the fully-assembled request. It performs
   * no LLM call — it is the same deterministic assembly, instrumented for
   * inspection.
   */
  buildReport(input: BuildInput): Report {
    const [, , rep] = this.assemble(input, true);
    return rep;
  }

  /**
   * assemble is the single source of truth for context assembly. When report is
   * true it fills and returns a Report describing how the budget was spent; when
   * false the returned Report is the zero value (the hot path skips the extra
   * bookkeeping).
   */
  private assemble(input: BuildInput, report: boolean): [llm.Request, number, Report] {
    // The budget is spent in estimated tokens, so a calibration above 1.0
    // leaves less of it: what the provider will count fits the real budget.
    const budget = Math.trunc(((this.cfg.budget ?? 0) * 1000) / calibrationScale(this.cfg.calibration));
    let remaining = budget;
    const rep: Report = { budget: 0, used: 0, sections: [], system: "", messages: null };
    const add = (name: string, priority: string, tokens: number, included: boolean, detail: string): void => {
      if (report) {
        rep.sections.push({ name, priority, tokens, included, detail });
      }
    };

    // Priority 1 — system core: always present.
    const systemCore = input.systemCore ?? "";
    const coreTokens = countTokens(systemCore);
    remaining -= coreTokens;
    add("system-core", "1", coreTokens, true, "always included");

    // Priority 2 — tool definitions: relevance-filtered, or, deferred, the
    // resident and promoted tools plus an index naming the rest.
    let tools: llm.ToolDef[] | undefined;
    let indexed: string[] | undefined;
    let index = "";
    const exposition = this.cfg.exposition ?? "";
    if (defers(exposition)) {
      const d = deferTools(
        input.tools ?? [],
        this.cfg.resident ?? [],
        input.promoted ?? [],
        [input.queryVector, input.resultVector],
        this.pickCount(),
      );
      tools = d.advertised;
      indexed = d.indexed;
      rep.picked = d.picked;
      index = d.index;
    } else {
      tools = this.selectTools(input.tools ?? [], input.queryVector, remaining);
    }
    const indexTokens = countTokens(index);
    rep.index_tokens = indexTokens > 0 ? indexTokens : undefined; // omitempty drops the zero
    let toolTok = indexTokens;
    for (const t of tools ?? []) {
      toolTok += toolTokens(t);
    }
    remaining -= toolTok;
    const toolCount = tools?.length ?? 0;
    let detail = `${toolCount} of ${input.tools?.length ?? 0} selected`;
    if (defers(exposition)) {
      detail = `${toolCount} advertised (${input.promoted?.length ?? 0} promoted), ${indexed?.length ?? 0} in the index`;
      if ((rep.picked?.length ?? 0) > 0) {
        detail = `${toolCount} advertised (${input.promoted?.length ?? 0} promoted, ${rep.picked?.length} picked), ${indexed?.length ?? 0} in the index`;
      }
    }
    add("tools", "2", toolTok, toolCount > 0, detail);
    rep.indexed = indexed;

    // Priority 2.5 — self model: capped at 600 tokens, omitted if budget is tight.
    let selfModel = "";
    const selfModelCap = 600;
    const systemSelf = input.systemSelf ?? "";
    if (systemSelf !== "") {
      const cost = Math.min(countTokens(systemSelf), selfModelCap);
      if (remaining >= cost) {
        selfModel = truncateTokens(systemSelf, selfModelCap);
        remaining -= cost;
        add("self-model", "2.5", cost, true, `capped at ${selfModelCap} tokens`);
      } else {
        add("self-model", "2.5", 0, false, "dropped: budget too tight");
      }
    } else {
      add("self-model", "2.5", 0, false, "empty");
    }

    // Priority 2.6 — enrichment: pull-surfaced related context, capped and
    // dropped when budget is tight (enrich, don't crowd out the turn).
    let enrichment = "";
    const enrichmentCap = 300;
    const systemEnrichment = input.systemEnrichment ?? "";
    if (systemEnrichment !== "") {
      const cost = Math.min(countTokens(systemEnrichment), enrichmentCap);
      if (remaining >= cost) {
        enrichment = truncateTokens(systemEnrichment, enrichmentCap);
        remaining -= cost;
        add("enrichment", "2.6", cost, true, `capped at ${enrichmentCap} tokens`);
      } else {
        add("enrichment", "2.6", 0, false, "dropped: budget too tight");
      }
    } else {
      add("enrichment", "2.6", 0, false, "empty");
    }

    // Priority 2.7 — compaction summary: capped at SummaryShare of the window.
    let summary = "";
    const summaryMin = 256;
    const systemSummary = input.systemSummary ?? "";
    if (systemSummary !== "") {
      const summaryCap = Math.max(summaryMin, Math.trunc(budget * SummaryShare));
      const cost = Math.min(countTokens(systemSummary), summaryCap);
      if (remaining >= cost) {
        summary = truncateTokens(systemSummary, summaryCap);
        remaining -= cost;
        add("summary", "2.7", cost, true, `capped at ${summaryCap} tokens`);
      } else {
        add("summary", "2.7", 0, false, "dropped: budget too tight");
      }
    } else {
      add("summary", "2.7", 0, false, "empty");
    }

    // Priority 3 — message history: keep most recent, drop oldest.
    const history = trimFront(input.history, remaining, messageTokens);
    let histTok = 0;
    for (const m of history ?? []) {
      histTok += messageTokens(m);
    }
    remaining -= histTok;
    add("history", "3", histTok, (history?.length ?? 0) > 0,
      `keeps ${history?.length ?? 0} of ${input.history?.length ?? 0} messages`);

    // Priority 4 — scratchpad: keep most recent entries, drop oldest.
    const scratchpad = trimFront(input.scratchpad, remaining, scratchpadTokens);
    let scratchTok = 0;
    for (const e of scratchpad ?? []) {
      scratchTok += scratchpadTokens(e);
    }
    remaining -= scratchTok;
    add("scratchpad", "4", scratchTok, (scratchpad?.length ?? 0) > 0,
      `keeps ${scratchpad?.length ?? 0} of ${input.scratchpad?.length ?? 0} entries`);

    // Priority 4.5 - analysis plan: advisory, capped, dropped when budget is tight and it yields to scratchpad entries.
    let plan = "";
    const analysisPlanCap = 500;
    const systemPlan = input.systemPlan ?? "";
    if (systemPlan !== "") {
      const cost = Math.min(countTokens(systemPlan), analysisPlanCap);
      if (remaining >= cost) {
        plan = truncateTokens(systemPlan, analysisPlanCap);
        remaining -= cost;
        add("plan", "4.5", cost, true, `capped at ${analysisPlanCap} tokens`);
      } else {
        add("plan", "4.5", 0, false, "dropped: budget too tight");
      }
    } else {
      add("plan", "4.5", 0, false, "empty");
    }

    // Priority 5 — system extras: include only when budget allows.
    let system = systemCore;
    // The index follows the role body so it stays in the reusable prefix: it
    // changes only when the catalog or the promoted set does.
    if (index !== "") {
      system += "\n\n" + index;
    }
    if (selfModel !== "") {
      system += "\n\n" + selfModel;
    }
    if (enrichment !== "") {
      system += "\n\n" + enrichment;
    }
    if (summary !== "") {
      system += "\n\n" + summary;
    }
    if (plan !== "") {
      system += "\n\n" + plan;
    }

    const systemExtras = input.systemExtras ?? "";
    const extrasIncluded = systemExtras !== "" && remaining >= this.extrasBudget();
    if (extrasIncluded) {
      system += "\n\n" + systemExtras;
      // Note: extras deliberately do not decrement `remaining` — matching the
      // long-standing budgeting behaviour, `used` does not count the extras band.
      add("extras", "5", countTokens(systemExtras), true, "included (not counted in used)");
    } else if (systemExtras !== "") {
      add("extras", "5", 0, false, `dropped: needs ${this.extrasBudget()} free tokens`);
    } else {
      add("extras", "5", 0, false, "empty");
    }

    // Add queued messages notification to system prompt if there are any.
    const queuedMessagesCount = input.queuedMessagesCount ?? 0;
    if (queuedMessagesCount > 0) {
      system += `\n\n[System: There are ${queuedMessagesCount} queued messages from the user. Use the queued_messages_get tool to read them.]`;
    }

    // Assemble messages: history followed by scratchpad entries.
    // Go: messages := append([]llm.Message(nil), history...) — nil when both are empty.
    // Go copies each Message struct into a fresh backing array, so a later
    // history mutation (a restricted turn's RestrictedInputStub) never reaches
    // a request already sent; copy the objects here the same way.
    let messages: llm.Message[] | undefined =
      history !== undefined && history.length > 0 ? history.map((m) => ({ ...m })) : undefined;
    for (const e of scratchpad ?? []) {
      if (messages === undefined) {
        messages = [];
      }
      for (const m of entryToMessages(e)) {
        messages.push(m);
      }
    }

    const used = this.calibrated(budget - remaining);
    if (report) {
      rep.budget = this.cfg.budget ?? 0;
      rep.used = used;
      rep.system = system;
      rep.messages = messages ?? null;
    }
    return [{ system, messages, tools }, used, rep];
  }

  /** budget returns the total token budget this builder was configured with. */
  budget(): number {
    return this.cfg.budget ?? 0;
  }

  /**
   * calibrated converts an estimate to the provider's count, as the builder's
   * Calibration has learned it.
   */
  calibrated(estimated: number): number {
    return Math.trunc((estimated * calibrationScale(this.cfg.calibration)) / 1000);
  }

  /**
   * observe feeds the Calibration one call: the usage the builder reported for
   * the request, and the input tokens the provider counted.
   */
  observe(reported: number, actual: number): void {
    const c = this.cfg.calibration;
    if (c === null || c === undefined) {
      return;
    }
    observeCalibration(c, Math.trunc((reported * 1000) / calibrationScale(c)), actual);
  }

  /**
   * picks reports whether requests advertise picks, so a caller knows whether a
   * ResultVector is worth embedding.
   */
  picks(): boolean {
    return this.pickCount() > 0;
  }

  // --------- tool selection ---------

  private selectTools(
    tools: ToolWithVector[] | undefined,
    queryVec: number[] | undefined,
    budget: number,
  ): llm.ToolDef[] | undefined {
    const alwaysSet = new Set<string>(this.cfg.alwaysTools ?? []);
    interface candidate {
      tool: llm.ToolDef;
      score: number;
      always: boolean;
    }
    const qv = queryVec ?? [];
    const cs: candidate[] = (tools ?? []).map((tw) => {
      let s = 0;
      if (qv.length > 0 && (tw.vector?.length ?? 0) > 0) {
        s = cosineSim(qv, tw.vector!);
      }
      return { tool: tw.tool, score: s, always: alwaysSet.has(tw.tool.name) };
    });

    // Always-include tools first, then descending relevance (stable, as Go's sort.SliceStable).
    cs.sort((a, b) => {
      if (a.always !== b.always) {
        return a.always ? -1 : 1;
      }
      if (a.score !== b.score) {
        return a.score > b.score ? -1 : 1;
      }
      return 0;
    });

    const topN = this.toolTopN();
    let selected: llm.ToolDef[] | undefined;
    let nonAlways = 0;
    let remaining = budget;

    for (const c of cs) {
      const cost = toolTokens(c.tool);
      if (c.always) {
        selected = selected ?? [];
        selected.push(c.tool);
        remaining -= cost;
      } else {
        if (nonAlways >= topN) {
          break;
        }
        if (remaining < cost) {
          continue;
        }
        selected = selected ?? [];
        selected.push(c.tool);
        remaining -= cost;
        nonAlways++;
      }
    }
    return selected;
  }

  // --------- config defaults ---------

  /**
   * pickCount is how many indexed tools a request advertises by rank: the configured
   * count, or its default, when hybrid; none otherwise.
   */
  private pickCount(): number {
    const exposition = this.cfg.exposition ?? "";
    if (exposition !== ExpositionHybrid) {
      return 0;
    }
    if ((this.cfg.picks ?? 0) > 0) {
      return this.cfg.picks!;
    }
    return DefaultHybridPicks;
  }

  private toolTopN(): number {
    const n = this.cfg.toolTopN ?? 0;
    return n > 0 ? n : 20;
  }

  private extrasBudget(): number {
    const n = this.cfg.extrasBudget ?? 0;
    return n > 0 ? n : 200;
  }
}

/** newBuilder returns a Builder with the given config. */
export function newBuilder(cfg: Config): Builder {
  return new Builder(cfg);
}

/**
 * Exposure is what a deferred request listed in its tool index rather than
 * advertised: the tools' names and the index's estimated size. Zero when ranked.
 */
export interface Exposure {
  indexed: string[] | undefined;
  indexTokens: number;
  // picked names the tools advertised because they ranked best against the
  // query (Config.picks), in rank order.
  picked: string[] | undefined;
}

// --------- helpers ---------

/**
 * trimFront keeps the tail of s whose total cost fits within budget,
 * dropping the oldest (front) elements first.
 */
export function trimFront<T>(s: T[] | undefined, budget: number, cost: (item: T) => number): T[] | undefined {
  if (budget <= 0) {
    return undefined;
  }
  const arr = s ?? [];
  let total = 0;
  for (const item of arr) {
    total += cost(item);
  }
  if (total <= budget) {
    return s;
  }
  let start = 0;
  while (total > budget && start < arr.length) {
    total -= cost(arr[start]!);
    start++;
  }
  return arr.slice(start);
}

export function entryToMessages(e: ScratchpadEntry): llm.Message[] {
  const aMsg: llm.Message = { Role: "assistant", Text: e.Thought, ToolCalls: null, ToolResults: null };
  if (e.ToolName !== "") {
    aMsg.ToolCalls = [{ ID: e.ToolCallID, Name: e.ToolName, input: e.tool_args }];
  }
  const msgs: llm.Message[] = [aMsg];
  if (e.ToolName !== "") {
    msgs.push({
      Role: "user",
      Text: "",
      ToolCalls: null,
      ToolResults: [{ ToolCallID: e.ToolCallID, Content: e.Observation, IsError: false }],
    });
  }
  return msgs;
}

// --------- token counting ---------

/**
 * bytesPerTokenNum/bytesPerTokenDen express the bytes-per-token estimate as a
 * rational number, so counting stays integer arithmetic: 3.45 bytes per token.
 *
 * It was 4, the approximation quoted for Claude models, and measurement says
 * that is too generous for what Nine actually sends. Reconciling the estimate
 * against provider-reported usage (R-LLM.8) over real turns put the true ratio
 * between 3.48 and 3.64 bytes per token, with the estimate under-counting on
 * **every** call by 9–13%.
 *
 * Under-counting is the harmful direction. The budget exists to keep a request
 * inside the model's context window; believing a request is 12% smaller than it
 * is spends headroom that was never there. Over-counting only trims a little
 * more than strictly necessary.
 *
 * So the divisor sits just below the smallest ratio observed rather than at the
 * median: 3.45 over-estimates by ~2.5% typically and did not under-count on any
 * measured call, where 3.5 — the median-fitting choice — still under-counts on
 * a few.
 *
 * Two things this is not. It is not per-content-class: the measured ratio was
 * stable across prose, code, tool-heavy and non-ASCII turns, because the system
 * prompt and tool schemas dominate every request and swamp the user's own text.
 * And it is not tokenizer-independent — it was measured against one model
 * family, and a model whose tokenizer differs materially will want its own
 * number. The mechanism for finding that out is the reconciliation logging,
 * which stays.
 */
export const bytesPerTokenNum = 100;
export const bytesPerTokenDen = 345;

/** byteLen is the byte length of s in UTF-8 — Go's len(s) on a string, used wherever Go counts bytes. */
export function byteLen(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/**
 * rawJSON is Go's string(json.RawMessage) over the parsed-value representation:
 * the raw JSON text of v, or "" when v is absent (a nil RawMessage).
 */
export function rawJSON(v: unknown): string {
  // Go's string(json.RawMessage) is the raw bytes of the original marshal. For
  // schema() values the port preserves the template text in a non-enumerable
  // __rawSchema property; for everything else re-marshal like encoding/json
  // (sorted map keys, HTML escaping) so token estimates match Go byte-for-byte.
  if (v === undefined) return "";
  const raw = rawSchemaText(v);
  return raw ?? goMarshal(v);
}

/**
 * estimateTokens is countTokens for callers outside the package — the same
 * estimate the budget is enforced with, exported so a caller sizing input
 * against the budget uses the estimator rather than a second copy of the ratio
 * that can drift from it.
 */
export function estimateTokens(s: string): number {
  return countTokens(s);
}

/**
 * countTokens estimates the token count of s at bytesPerTokenNum/bytesPerTokenDen
 * bytes per token, rounding up.
 */
export function countTokens(s: string): number {
  if (s === "") {
    return 0;
  }
  return Math.floor((byteLen(s) * bytesPerTokenNum + bytesPerTokenDen - 1) / bytesPerTokenDen);
}

/**
 * toolTokens estimates the tokens one tool definition costs in a request, the
 * figure the tool budget is spent in. (Go's exported ToolTokens.)
 */
export function toolTokens(t: llm.ToolDef): number {
  return countTokens(t.name + " " + t.description + " " + rawJSON(t.input_schema));
}

export function messageTokens(m: llm.Message): number {
  let n = countTokens(m.Text);
  for (const tc of m.ToolCalls ?? []) {
    n += countTokens(tc.Name + " " + rawJSON(tc.input));
  }
  for (const tr of m.ToolResults ?? []) {
    n += countTokens(tr.Content);
  }
  return n;
}

export function scratchpadTokens(e: ScratchpadEntry): number {
  let n = countTokens(e.Thought + " " + e.Observation);
  if (e.ToolName !== "") {
    n += countTokens(e.ToolName + " " + rawJSON(e.tool_args));
  }
  return n;
}

// --------- cosine similarity ---------

export function cosineSim(a: number[], b: number[]): number {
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
  // Go converts the result to float32; Math.fround is the same rounding.
  return Math.fround(dot / (Math.sqrt(na) * Math.sqrt(nb)));
}

/**
 * truncateTokens truncates s to approximately maxTokens, using the same
 * bytes-per-token estimate as countTokens so a string counted as fitting is not
 * then cut by a different rule. Go slices bytes (possibly splitting a rune);
 * decoding the cut re-encodes the split rune as U+FFFD, which is also what
 * Go's json.Marshal emits for the invalid byte.
 */
export function truncateTokens(s: string, maxTokens: number): string {
  const limit = Math.trunc((maxTokens * bytesPerTokenDen) / bytesPerTokenNum);
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= limit) {
    return s;
  }
  return buf.subarray(0, limit).toString("utf8");
}
