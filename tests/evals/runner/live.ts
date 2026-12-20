// Ported from tests/evals/runner/live.go.
//
// Track L — live models (docs/evals.md §5, §6). A case is run against each
// applicable model `runs` times and marked passing when the pass fraction meets
// pass_threshold. A failure at or above the case's expected_pass_min_class is
// fatal to the suite; a failure below it is reported but tolerated (a 3B model
// missing a 3-hop task is expected signal, not a regression).
//
// Wire types keep their json tag names (snake_case); omitempty → optional, and
// a Go empty string that omitempty would drop is stored as undefined so
// JSON.stringify drops it too.
import type { Provider } from "../../../src/llm/index.js";
import { grade, newTrace, type GradeResult, type JudgeFunc } from "./assert.js";
import type { Harness, RunResult } from "./harness.js";
import { parseThreshold, type Case } from "./case.js";
import { ClassNano, classOf, modelClassString, parseClass } from "./models.js";
import { metricsOf, type RunMetrics } from "./metrics.js";

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// RunOutcome records one repetition's verdict.
export interface RunOutcome {
  pass: boolean;
  failures?: string[];
  error?: string;
  // Metrics is the run's cost, zero when it aborted with error.
  metrics: RunMetrics;
}

// zeroRunMetrics is the Go zero RunMetrics (tool_calls omitted by omitempty).
function zeroRunMetrics(): RunMetrics {
  return { turns: 0, llm_calls: 0, tool_searches: 0, promotions: 0, prompt_tokens: 0, tool_tokens_max: 0 };
}

// CaseModelResult is a case's aggregate verdict on one model across all runs.
export interface CaseModelResult {
  case_id: string;
  model: string;
  // Arm is the tool-exposition mode the case ran in, "" for the default
  // (omitempty: stored as undefined when "").
  arm?: string;
  class: string;
  tier: string;
  runs: RunOutcome[];
  passes: number;
  threshold: string;
  threshold_ok: boolean;
  // Fatal is true when the model failed the threshold at or above the case's
  // expected_pass_min_class — a real regression, versus a tolerated below-class miss.
  fatal: boolean;

  // Skipped names the unmet requirement when the case did not run at all
  // (requires_env). A skip is never fatal — it means "not measured here", and
  // reporting it is what keeps that distinct from "passed".
  skipped?: string;
}

// passFraction returns passes/total as a display string. (Go: PassFraction.)
export function passFraction(r: CaseModelResult): string {
  return `${r.passes}/${r.runs.length}`;
}

// runCaseModel runs c against one model `c.runs` times and aggregates the verdict.
// A per-run timeout of c.timeout_seconds bounds each repetition. judgeFn may be
// null/undefined (cases without a judge don't need one; a case that declares a
// judge with a null judgeFn fails in grade, surfacing the misconfiguration).
// (Go: RunCaseModel.)
export async function runCaseModel(
  signal: AbortSignal | undefined,
  h: Harness,
  c: Case,
  model: string,
  provider: Provider,
  judgeFn: JudgeFunc | null | undefined,
): Promise<CaseModelResult> {
  const res: CaseModelResult = {
    case_id: c.id ?? "",
    model,
    class: modelClassString(classOf(model)),
    tier: c.tier ?? "",
    runs: [],
    passes: 0,
    threshold: c.pass_threshold ?? "",
    threshold_ok: false,
    fatal: false,
  };

  for (let i = 0; i < (c.runs ?? 0); i++) {
    const out = await runWithRetry(signal, h, c, provider, judgeFn);
    if (out.pass) {
      res.passes++;
    }
    res.runs.push(out);
  }

  res.threshold_ok = thresholdMet(c.pass_threshold ?? "", res.passes, res.runs.length);
  if (!res.threshold_ok) {
    // Go: expected, _ := ParseClass(...) — the error is ignored, leaving the
    // zero value ClassNano.
    let expected = ClassNano;
    try {
      expected = parseClass(c.models?.expected_pass_min_class ?? "");
    } catch {
      // ignored, as in Go
    }
    res.fatal = classOf(model) >= expected;
  }
  return res;
}

// maxRunAttempts bounds how many times a single repetition is retried when it
// aborts with a transient infrastructure error (see transientRunErr). A graded
// verdict — pass or a real assertion failure — is never retried.
const maxRunAttempts = 3;

// runWithRetry executes one repetition, retrying only when it aborts with a
// transient provider/infra error rather than producing a verdict. Flaky local
// backends (an Ollama tool-call parse glitch, a slow-host deadline) otherwise
// count as failures and mask a model's real behavior; a genuine grading failure
// is returned on the first try.
async function runWithRetry(
  signal: AbortSignal | undefined,
  h: Harness,
  c: Case,
  provider: Provider,
  judgeFn: JudgeFunc | null | undefined,
): Promise<RunOutcome> {
  let out: RunOutcome = { pass: false, metrics: zeroRunMetrics() }; // Go: var out RunOutcome
  for (let attempt = 1; attempt <= maxRunAttempts; attempt++) {
    // Go: rctx, cancel := context.WithTimeout(ctx, timeout); ... cancel().
    // AbortSignal.timeout cannot be cancelled early, so there is no cancel();
    // the signal is only read by the run, which has already returned.
    const timeout = AbortSignal.timeout((c.timeout_seconds ?? 0) * 1000);
    const rctx = signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout;
    out = await runOnce(rctx, h, c, provider, judgeFn);
    // Go: if out.Err == "" || !transientRunErr(out.Err) || ctx.Err() != nil { break }
    if (!out.error || !transientRunErr(out.error) || (signal?.aborted ?? false)) {
      break;
    }
  }
  return out;
}

// transientRunErr reports whether a run's abort error is infrastructure flakiness
// worth retrying (a provider timeout, a malformed streamed tool call, a dropped
// connection) rather than a stable failure that a retry cannot fix.
function transientRunErr(msg: string): boolean {
  for (const s of [
    "deadline exceeded",
    "XML syntax error", // Ollama occasionally emits a malformed tool-call element
    "connection refused",
    "connection reset",
    "unexpected EOF",
    "EOF",
    "timeout",
    "temporarily unavailable",
    "429",
    "500",
    "502",
    "503",
  ]) {
    if (msg.includes(s)) {
      return true;
    }
  }
  return false;
}

// runOnce executes and grades a single repetition.
async function runOnce(
  signal: AbortSignal | undefined,
  h: Harness,
  c: Case,
  provider: Provider,
  judgeFn: JudgeFunc | null | undefined,
): Promise<RunOutcome> {
  let run: RunResult;
  try {
    run = await h.run(signal, c, provider);
  } catch (err) {
    return { pass: false, error: errMessage(err), metrics: zeroRunMetrics() };
  }
  try {
    // Go: g := Grade(c, run, judgeFn)
    const g: GradeResult = await grade(c, run, judgeFn ?? null);
    return {
      pass: g.pass,
      // Go's nil slice is dropped by omitempty; an empty array is not, so store
      // undefined when there are no failures.
      failures: g.failures.length > 0 ? g.failures : undefined,
      metrics: metricsOf(newTrace(run.events)),
    };
  } finally {
    run.close(); // Go: defer run.Close()
  }
}

// thresholdMet reports whether passes/total satisfies a "k/n" threshold. The
// threshold's denominator is advisory; the actual denominator is total runs, so
// "2/3" means "at least ceil(2/3 * total) passes". "all" requires every run;
// "any" requires one.
function thresholdMet(threshold: string, passes: number, total: number): boolean {
  if (total === 0) {
    return false;
  }
  switch (threshold) {
    case "all":
    case "":
      return passes === total;
    case "any":
      return passes >= 1;
  }
  let k: number, n: number;
  try {
    [k, n] = parseThreshold(threshold);
  } catch {
    // Go: if err != nil || n == 0 { return passes == total }
    return passes === total;
  }
  if (n === 0) {
    return passes === total;
  }
  // Scale the required fraction to the actual run count.
  // Go: required := (k*total + n - 1) / n — integer division, all positive.
  let required = Math.floor((k * total + n - 1) / n); // ceil(k/n * total)
  if (required < 1) {
    required = 1;
  }
  return passes >= required;
}
