// Ported from tests/evals/runner/report.go.
//
// Suite ties the pieces together: it runs Track R (replay fixtures) and Track L
// (the live model matrix) over a set of cases and produces a Report with a
// rendered cases × models grid (docs/evals.md §8).
//
// Report/CaseModelResult/ReplayCaseResult are wire types (written as JSON by
// writeJSON): json tag names kept, omitempty → optional with undefined standing
// in for the Go zero value the tag would drop. Suite is internal → camelCase.
import fs from "node:fs/promises";
import path from "node:path";
import { log } from "../../../src/util/logger.js";
import type { Provider } from "../../../src/llm/index.js";
import { TrackBoth, TrackLive, TrackReplay, missingEnv, type Case } from "./case.js";
import type { Harness } from "./harness.js";
import { journalFile, replayDir, replayFixture } from "./replay.js";
import type { JudgeFunc } from "./assert.js";
import { applicableArms, withArm } from "./arms.js";
import { runCaseModel, passFraction, type CaseModelResult } from "./live.js";
import { applicableModels, classOf, modelClassString } from "./models.js";
import { summarize, toolUse, truncate, type ArmSummary, type RunMetrics, type ToolUse } from "./metrics.js";

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Suite ties the pieces together: it runs Track R (replay fixtures) and Track L
// (the live model matrix) over a set of cases and produces a Report.
export class Suite {
  harness!: Harness;
  models!: string[] | null; // requested matrix (Track L)
  arms?: string[]; // requested arms (NINE_EVAL_ARMS); none runs the default once
  providerFor!: (model: string) => Provider; // builds a provider per model
  judgeFn?: JudgeFunc | null; // may be null
  replayRoot!: string; // tests/evals/replay

  constructor(init?: Partial<Suite>) {
    Object.assign(this, init);
  }

  // runReplay executes every Track-R (replay/both) case that has a recorded
  // fixture and returns the verdicts (null when there were none — Go's nil
  // slice, which marshals as null). Cases without a fixture yet are reported as
  // errors so a missing recording is visible rather than silently skipped.
  async runReplay(signal: AbortSignal | undefined, cases: Case[]): Promise<ReplayCaseResult[] | null> {
    let out: ReplayCaseResult[] | undefined;
    for (const c of cases) {
      if (c.track !== TrackReplay && c.track !== TrackBoth) {
        continue;
      }
      const dir = replayDir(this.replayRoot, c.id ?? "");
      const rc: ReplayCaseResult = { case_id: c.id ?? "", pass: false };
      let statErr: unknown;
      try {
        await fs.stat(path.join(dir, journalFile));
      } catch (err) {
        statErr = err;
      }
      if (statErr !== undefined) {
        rc.error = "no recorded fixture (record it first)";
        (out ??= []).push(rc);
        continue;
      }
      try {
        const rr = await replayFixture(signal, dir);
        rc.pass = rr.pass();
        rc.divergence = rr.divergence === "" ? undefined : rr.divergence; // omitempty
      } catch (err) {
        rc.error = errMessage(err);
      }
      (out ??= []).push(rc);
      if (rc.error !== undefined) {
        log.error("replay case errored", "case", rc.case_id, "err", rc.error);
      } else if (!rc.pass) {
        log.error("replay case DIVERGED", "case", rc.case_id, "divergence", rc.divergence);
      } else {
        log.info("replay case ok", "case", rc.case_id);
      }
    }
    return out ?? null;
  }

  // runLive executes every Track-L (live/both) case against its applicable models
  // and returns the aggregated verdicts (null when there were none). A model
  // with no provider (e.g. missing API key) yields a fatal-free error result so
  // the grid still renders.
  //
  // Each verdict is logged as it lands (logLiveProgress) so an interrupted run
  // still reports what it measured.
  async runLive(signal: AbortSignal | undefined, cases: Case[]): Promise<CaseModelResult[] | null> {
    let out: CaseModelResult[] | undefined;
    let total = 0;
    for (const c of cases) {
      if (c.track === TrackLive || c.track === TrackBoth) {
        total += applicableModels(c, this.models ?? []).length * applicableArms(c, this.arms ?? []).length;
      }
    }
    let done = 0;
    for (const c of cases) {
      if (c.track !== TrackLive && c.track !== TrackBoth) {
        continue;
      }
      const arms = applicableArms(c, this.arms ?? []);
      // Recorded, not dropped: a case that never ran must not read as a pass.
      const missing = missingEnv(c);
      if (missing.length > 0) {
        for (const model of applicableModels(c, this.models ?? [])) {
          for (const arm of arms) {
            const r: CaseModelResult = {
              case_id: c.id ?? "",
              model,
              arm: arm === "" ? undefined : arm, // omitempty
              class: modelClassString(classOf(model)),
              tier: c.tier ?? "",
              runs: [],
              passes: 0,
              threshold: c.pass_threshold ?? "",
              threshold_ok: false,
              fatal: false,
              skipped: "requires " + missing.join(", "),
            };
            (out ??= []).push(r);
            done++;
            logLiveProgress(done, total, r, 0);
          }
        }
        continue;
      }
      for (const model of applicableModels(c, this.models ?? [])) {
        let provider: Provider;
        try {
          provider = this.providerFor(model);
        } catch (err) {
          for (const arm of arms) {
            const r: CaseModelResult = {
              case_id: c.id ?? "",
              model,
              arm: arm === "" ? undefined : arm, // omitempty
              class: modelClassString(classOf(model)),
              tier: c.tier ?? "",
              runs: [{ pass: false, error: errMessage(err), metrics: zeroRunMetrics() }],
              passes: 0,
              threshold: c.pass_threshold ?? "",
              threshold_ok: false,
              fatal: false,
            };
            (out ??= []).push(r);
            done++;
            log.error("eval case has no provider", "n", `${done}/${total}`, "case", c.id ?? "", "model", model, "err", errMessage(err));
          }
          continue;
        }
        for (const arm of arms) {
          const started = Date.now();
          const r = await runCaseModel(signal, this.harness, withArm(c, arm), model, provider, this.judgeFn);
          r.arm = arm === "" ? undefined : arm; // omitempty
          (out ??= []).push(r);
          done++;
          logLiveProgress(done, total, r, Date.now() - started);
        }
      }
    }
    return out ?? null;
  }

  // run executes both tracks and returns a Report. (Go: (*Suite).Run.)
  async run(signal: AbortSignal | undefined, cases: Case[]): Promise<Report> {
    const r = new Report();
    r.started_at = new Date();
    r.models = this.models ?? null; // no omitempty: Go's nil slice marshals as null
    r.arms = this.arms;
    r.replay = await this.runReplay(signal, cases);
    r.live = await this.runLive(signal, cases);
    const summary = summarize(r.live);
    r.summary = summary.length > 0 ? summary : undefined; // omitempty drops the empty slice
    const [toolUseList, gradedRuns] = toolUse(r.live);
    r.tool_use = toolUseList; // undefined when empty — omitempty
    r.graded_runs = gradedRuns > 0 ? gradedRuns : undefined; // omitempty drops 0
    r.finished_at = new Date();
    return r;
  }
}

// zeroRunMetrics is the Go zero RunMetrics (tool_calls omitted by omitempty).
function zeroRunMetrics(): RunMetrics {
  return { turns: 0, llm_calls: 0, tool_searches: 0, promotions: 0, prompt_tokens: 0, tool_tokens_max: 0 };
}

// Report is the full result of a suite run: per-(case,model) live verdicts and
// per-case replay verdicts, plus the timing envelope. Wire type: json tag names
// kept; time.Time → Date (JSON.stringify emits the ISO string on the wire).
export class Report {
  started_at!: Date;
  finished_at!: Date;
  models!: string[] | null;
  arms?: string[];
  live!: CaseModelResult[] | null;
  replay!: ReplayCaseResult[] | null;
  // Summary is the live runs' cost per model and arm.
  summary?: ArmSummary[];
  // ToolUse is how often each tool was called across GradedRuns runs.
  tool_use?: ToolUse[];
  graded_runs?: number;

  // fatal reports whether the suite should fail CI: any replay divergence/error or
  // any at-or-above-class live threshold miss. (Go: (*Report).Fatal.)
  fatal(): boolean {
    for (const rc of this.replay ?? []) {
      if (!rc.pass) {
        return true;
      }
    }
    for (const lc of this.live ?? []) {
      if (lc.fatal) {
        return true;
      }
    }
    return false;
  }

  // writeJSON writes the report as pretty JSON to path (creating parent dirs).
  // (Go: (*Report).WriteJSON.)
  async writeJSON(filePath: string): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o755 });
    const b = goMarshalIndent(this) + "\n";
    await fs.writeFile(filePath, b, { mode: 0o644 });
  }

  // renderGrid renders the live results as a cases × models table, with a leading
  // Track-R column; with arms, each model has a column per arm. A cell shows the
  // pass fraction; a trailing "!" marks a fatal (at-or-above-class) miss, "~" a
  // tolerated below-class miss. (Go: (*Report).RenderGrid.)
  renderGrid(): string {
    // Collect the case order and the model columns actually present.
    const caseIDs: string[] = [];
    const seenCase = new Set<string>();
    const byCaseModel = new Map<string, CaseModelResult>();
    const modelSet = new Set<string>();
    for (const lc of this.live ?? []) {
      if (!seenCase.has(lc.case_id)) {
        seenCase.add(lc.case_id);
        caseIDs.push(lc.case_id);
      }
      byCaseModel.set(lc.case_id + "\x00" + lc.model + "\x00" + (lc.arm ?? ""), lc);
      modelSet.add(lc.model);
    }
    const replayByCase = new Map<string, ReplayCaseResult>();
    for (const rc of this.replay ?? []) {
      replayByCase.set(rc.case_id, rc);
      if (!seenCase.has(rc.case_id)) {
        seenCase.add(rc.case_id);
        caseIDs.push(rc.case_id);
      }
    }
    let models = this.models ?? [];
    if (models.length === 0) {
      models = [...modelSet].sort(); // Go: sort.Strings
    }

    let arms = this.arms ?? [];
    let width = 14;
    if (arms.length === 0) {
      arms = [""];
    } else {
      width = 22;
    }
    const cols: { model: string; arm: string }[] = [];
    for (const m of models) {
      for (const a of arms) {
        cols.push({ model: m, arm: a });
      }
    }

    const ljust = (s: string, w: number): string => (s.length >= w ? s : s + " ".repeat(w - s.length));
    let b = "";
    // Header.
    b += ljust("case", 32) + " " + ljust("replay", 8);
    for (const col of cols) {
      let name = col.model;
      if (col.arm !== "") {
        name += " " + col.arm;
      }
      b += " " + ljust(truncate(name, width), width); // Go: " %-*s", width, ...
    }
    b += "\n";
    // Rows.
    for (const id of caseIDs) {
      b += ljust(truncate(id, 32), 32) + " ";
      const rc = replayByCase.get(id);
      const hasReplay = rc !== undefined;
      if (!hasReplay) {
        b += ljust("-", 8);
      } else if (rc.pass) {
        b += ljust("pass", 8);
      } else {
        b += ljust("FAIL", 8);
      }
      for (const col of cols) {
        const lc = byCaseModel.get(id + "\x00" + col.model + "\x00" + col.arm);
        if (lc === undefined) {
          b += " " + ljust("-", width);
          continue;
        }
        if (lc.skipped !== undefined && lc.skipped !== "") {
          b += " " + ljust("skip", width);
          continue;
        }
        let cell = passFraction(lc);
        if (!lc.threshold_ok) {
          if (lc.fatal) {
            cell += " !";
          } else {
            cell += " ~";
          }
        }
        b += " " + ljust(cell, width);
      }
      b += "\n";
    }
    b += "\nlegend: ! = fatal (>= expected class)   ~ = tolerated (below expected class)\n";
    return b;
  }
}

// ReplayCaseResult is one Track-R case's verdict. Wire type: json tag names kept.
export interface ReplayCaseResult {
  case_id: string;
  pass: boolean;
  divergence?: string;
  error?: string;
}

// logLiveProgress reports one finished case/model verdict.
//
// The grid renders only after every case completes, so without this a run that
// is interrupted — most often by the test binary's own -timeout — reports
// nothing at all, however far it got. Emitting a line per verdict makes a
// partial run still worth reading, and gives a sense of pace while a long matrix
// is in flight.
function logLiveProgress(i: number, total: number, r: CaseModelResult, elapsedMs: number): void {
  const took = roundDurationSeconds(elapsedMs); // Go: elapsed.Round(time.Second)
  const n = `${i}/${total}`;
  const arm = r.arm ?? "";
  if (r.skipped !== undefined && r.skipped !== "") {
    log.info("eval case skipped", "n", n, "case", r.case_id, "model", r.model, "arm", arm, "reason", r.skipped);
  } else if (r.fatal) {
    log.error("eval case FAILED", "n", n, "case", r.case_id, "model", r.model, "arm", arm, "passes", passFraction(r), "threshold", r.threshold, "took", took);
  } else if (!r.threshold_ok) {
    log.warn("eval case below threshold (tolerated: under expected class)", "n", n, "case", r.case_id, "model", r.model, "arm", arm, "passes", passFraction(r), "threshold", r.threshold, "took", took);
  } else {
    log.info("eval case ok", "n", n, "case", r.case_id, "model", r.model, "arm", arm, "passes", passFraction(r), "threshold", r.threshold, "took", took);
  }
}

// roundDurationSeconds renders a duration the way Go's
// Duration.Round(time.Second).String() does ("0s", "3s", "5m0s", "1h0m0s").
function roundDurationSeconds(ms: number): string {
  let s = Math.round(ms / 1000); // Go Round: half away from zero (positive here)
  if (s < 0) {
    s = 0;
  }
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  if (h > 0) {
    return `${h}h${m}m${s}s`;
  }
  if (m > 0) {
    return `${m}m${s}s`;
  }
  return `${s}s`;
}

// goMarshalIndent renders v the way json.MarshalIndent(v, "", "  ") does,
// including Go's default HTML escaping of <, > and & inside strings (those
// characters only occur inside string values in JSON output, so the global
// replace is exact).
function goMarshalIndent(v: unknown): string {
  return JSON.stringify(v, null, "  ")
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
}
