// Ported from tests/evals/runner/metrics.go.
//
// RunMetrics measures one run's cost, so two arms can be compared on more than
// their pass rates (adr/deferred-tool-schemas.md §7.1, §7.4).
//
// Report's RenderCost method is ported as the standalone renderCost(r) here so
// this file only needs Report as a type (avoids a runtime import cycle with
// report.ts, which imports summarize/toolUse from here).
import type { Trace } from "./assert.js";
import type { CaseModelResult } from "./live.js";
import type { Report } from "./report.js";

// RunMetrics measures one run's cost. Wire type: json tag names kept.
export interface RunMetrics {
  turns: number;
  llm_calls: number;
  tool_searches: number;
  promotions: number;
  // PromptTokens sums every request's input: the provider's count where it
  // reports one, else the builder's estimate.
  prompt_tokens: number;
  // ToolTokensMax is the largest estimated tool block any request carried.
  tool_tokens_max: number;
  // ToolCalls counts calls per tool; the report sums them into ToolUse.
  tool_calls?: Record<string, number>;
}

// metricsOf builds the wire metrics from a journal trace. (Go: metricsOf.)
export function metricsOf(t: Trace): RunMetrics {
  return {
    turns: t.userTurns,
    llm_calls: t.llmCalls,
    tool_searches: t.toolCalls.get("tool_search") ?? 0, // Go: missing map key is 0
    promotions: t.promotions,
    prompt_tokens: t.promptTokens(),
    tool_tokens_max: t.toolTokensMax,
    // Go assigns the map itself (marshaled as a JSON object); an empty map is
    // dropped by omitempty, so an empty map is stored as undefined here
    // (JSON.stringify drops undefined). The Trace's Map becomes a plain object
    // on the wire.
    tool_calls: t.toolCalls.size > 0 ? Object.fromEntries(t.toolCalls) : undefined,
  };
}

// ToolUse is how often one tool was called across a report's live runs: the
// data the deferred mode's resident set is derived from (§3.1).
export interface ToolUse {
  name: string;
  // Runs is the number of graded runs that called the tool at least once.
  runs: number;
  calls: number;
}

// toolUse sums the per-run tool calls of every graded run, most-used first.
// Returns the list (undefined when empty — Go's nil slice, dropped by
// omitempty) and the number of graded runs. (Go: toolUse.)
export function toolUse(results: CaseModelResult[] | null | undefined): [use: ToolUse[] | undefined, runs: number] {
  const byName = new Map<string, ToolUse>();
  let runs = 0;
  for (const r of results ?? []) {
    for (const o of r.runs) {
      if (o.error) {
        continue;
      }
      runs++;
      for (const [name, n] of Object.entries(o.metrics.tool_calls ?? {})) {
        let u = byName.get(name);
        if (!u) {
          u = { name, runs: 0, calls: 0 };
          byName.set(name, u);
        }
        u.runs++;
        u.calls += n;
      }
    }
  }
  let use: ToolUse[] | undefined;
  for (const u of byName.values()) {
    (use ??= []).push(u);
  }
  if (use) {
    // Go: slices.SortFunc with cmp.Or(b.Runs-a.Runs, b.Calls-a.Calls, strings.Compare(a.Name, b.Name))
    use.sort((a, b) => b.runs - a.runs || b.calls - a.calls || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
  return [use, runs];
}

// ArmSummary is one model and arm's cost over the runs that passed: the
// figures §7.5 compares arms by.
export interface ArmSummary {
  model: string;
  arm?: string;
  // Passed and Runs count graded runs.
  passed: number;
  runs: number;
  // The medians are over passed runs only: a failed run's cost says nothing
  // about what the work costs.
  median_prompt_tokens: number;
  median_turns: number;
  median_llm_calls: number;
  tool_tokens_max: number;
}

// summarize groups results by model and arm, in first-seen order. (Go: summarize.)
export function summarize(results: CaseModelResult[] | null | undefined): ArmSummary[] {
  interface Acc {
    sum: ArmSummary;
    prompt: number[];
    turns: number[];
    llmCall: number[];
  }
  const order: string[] = [];
  const byKey = new Map<string, Acc>();
  for (const r of results ?? []) {
    const key = r.model + "\x00" + (r.arm ?? "");
    let a = byKey.get(key);
    if (!a) {
      a = {
        sum: {
          model: r.model,
          arm: r.arm,
          passed: 0,
          runs: 0,
          median_prompt_tokens: 0,
          median_turns: 0,
          median_llm_calls: 0,
          tool_tokens_max: 0,
        },
        prompt: [],
        turns: [],
        llmCall: [],
      };
      byKey.set(key, a);
      order.push(key);
    }
    for (const o of r.runs) {
      if (o.error) {
        continue;
      }
      a.sum.runs++;
      a.sum.tool_tokens_max = Math.max(a.sum.tool_tokens_max, o.metrics.tool_tokens_max); // Go: max(...)
      if (!o.pass) {
        continue;
      }
      a.sum.passed++;
      a.prompt.push(o.metrics.prompt_tokens);
      a.turns.push(o.metrics.turns);
      a.llmCall.push(o.metrics.llm_calls);
    }
  }
  const out: ArmSummary[] = [];
  for (const key of order) {
    const a = byKey.get(key)!;
    a.sum.median_prompt_tokens = median(a.prompt);
    a.sum.median_turns = median(a.turns);
    a.sum.median_llm_calls = median(a.llmCall);
    out.push(a.sum);
  }
  return out;
}

// median returns the middle value, the lower of the two middles for an even
// count, or 0 for none.
function median(xs: number[]): number {
  if (xs.length === 0) {
    return 0;
  }
  const s = [...xs].sort((a, b) => a - b); // Go: slices.Sort (numeric)
  return s[Math.floor((s.length - 1) / 2)] ?? 0; // Go: s[(len(s)-1)/2]
}

// truncate cuts s to n BYTES (Go len/slicing are bytes, so this goes through
// the UTF-8 encoding and may split a multi-byte rune exactly as Go would),
// replacing the last byte with "…".
export function truncate(s: string, n: number): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= n) {
    return s;
  }
  if (n <= 1) {
    return buf.subarray(0, n).toString("utf8");
  }
  return buf.subarray(0, n - 1).toString("utf8") + "…";
}

// ljust/rjust are the %-Ns / %Nd verbs of the report tables.
function ljust(s: string, w: number): string {
  return s.length >= w ? s : s + " ".repeat(w - s.length);
}
function rjust(s: string, w: number): string {
  return s.length >= w ? s : " ".repeat(w - s.length) + s;
}

// renderCost renders the per-model, per-arm summary and the tool-use table.
// (Go: (*Report).RenderCost.)
export function renderCost(r: Report): string {
  let b = "";
  const row = (cells: [s: string, w: number, left: boolean][]): string =>
    cells.map(([s, w, left]) => (left ? ljust(s, w) : rjust(s, w))).join(" ") + "\n";
  b += row([
    ["model", 16, true],
    ["arm", 9, true],
    ["passed", 9, true],
    ["prompt tok/run", 14, false],
    ["turns/run", 12, false],
    ["llm/run", 10, false],
    ["tool tok max", 14, false],
  ]);
  for (const s of r.summary ?? []) {
    const arm = s.arm === undefined || s.arm === "" ? "-" : s.arm;
    b += row([
      [truncate(s.model, 16), 16, true],
      [arm, 9, true],
      [`${s.passed}/${s.runs}`, 9, true], // Go: %-9s of fmt.Sprintf("%d/%d", ...)
      [String(s.median_prompt_tokens), 14, false],
      [String(s.median_turns), 12, false],
      [String(s.median_llm_calls), 10, false],
      [String(s.tool_tokens_max), 14, false],
    ]);
  }
  b += "\nmedians over passed runs\n";
  if ((r.tool_use?.length ?? 0) > 0) {
    b += "\n" + row([
      ["tool", 28, true],
      ["runs", 12, false],
      ["calls", 8, false],
    ]);
    for (const u of r.tool_use ?? []) {
      b += row([
        [truncate(u.name, 28), 28, true],
        [`${u.runs}/${r.graded_runs ?? 0}`, 12, false], // Go: %12s of Sprintf("%d/%d", u.Runs, r.GradedRuns)
        [String(u.calls), 8, false],
      ]);
    }
  }
  return b;
}
