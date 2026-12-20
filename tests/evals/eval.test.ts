/**
 * Port of tests/evals/eval_test.go: the runnable entry point for the Nine eval
 * suite. Track R (replay) and case validation are infra-free and always run;
 * the live matrix (Track L) is opt-in via NINE_EVALS_LIVE=1 + NINE_EVAL_MODELS.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// Side-effect import: the harness's module graph loads only some memory
// modules, so Store methods defined in the others (sessionEventsAfter,
// eventCursorGet, notificationListPending, ...) are never installed and
// subscribers crash with "x is not a function". Loading the memory barrel
// installs them all (same fix as snapshot.test.ts).
import "../../src/memory/index.js";

import {
  loadCases,
  replayDir,
  replayFixture,
  parseArms,
  providerFor,
  newJudge,
  evalEmbedder,
  evalContextBudget,
  Harness,
  Suite,
  TrackReplay,
  TrackBoth,
  type Case,
} from "./runner/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const casesDir = path.join(here, "cases");
const replayRoot = path.join(here, "replay");
const reportsDir = path.join(here, "reports");

describe("evals", () => {
  it("TestCasesValidate: loads and validates every case", async () => {
    const cases = await loadCases(casesDir);
    expect(cases.length).toBeGreaterThan(0);
    console.log(`loaded ${cases.length} cases`);
  });

  it("TestReplayFixtures: replays every recorded fixture and asserts equality", async () => {
    const cases = await loadCases(casesDir);
    let ran = 0;
    for (const c of cases) {
      if (c.track !== TrackReplay && c.track !== TrackBoth) continue;
      const dir = replayDir(replayRoot, c.id);
      if (!fs.existsSync(path.join(dir, "journal.json"))) {
        console.log(`skip ${c.id}: no fixture recorded yet`);
        continue;
      }
      ran++;
      const rr = await replayFixture(undefined, dir);
      if (!rr.pass()) {
        throw new Error(`replay diverged from recorded: ${rr.divergence}`);
      }
    }
    if (ran === 0) {
      console.log("no recorded fixtures to replay");
    }
    expect(ran).toBeGreaterThan(0);
  });

  // TestLiveMatrix runs Track L across the requested models. Opt-in:
  //   NINE_EVALS_LIVE=1 NINE_EVAL_MODELS=mlx-community/Qwen3.5-4B-MLX-4bit \
  //   NINE_EVAL_PROVIDER=mlx NINE_LLM_ENDPOINT=http://localhost:8000/v1 \
  //   NINE_BINARY=$PWD/dist/cmd/nine/main.js npx vitest run tests/evals -t TestLiveMatrix
  // (Go: TestLiveMatrix, driven by `make eval-live`. NINE_EVAL_TIMEOUT is the
  // per-matrix timeout in seconds, Go's -timeout flag; vitest's own test
  // timeout must cover it.)
  it(
    "TestLiveMatrix",
    { timeout: Math.max(120, Number.parseInt(process.env.NINE_EVAL_TIMEOUT ?? "7200", 10) || 7200) * 1000 },
    async () => {
    if (process.env.NINE_EVALS_LIVE !== "1") {
      console.log("live matrix skipped (set NINE_EVALS_LIVE=1 to run)");
      return;
    }
    const models = splitList(process.env.NINE_EVAL_MODELS ?? "");
    if (models.length === 0) {
      throw new Error("set NINE_EVAL_MODELS to a comma-separated model list");
    }

    // Cases that declare an MCP server point at this fixture by name
    // (`${NINE_EVAL_MCP_FIXTURE}`). The Go suite compiles internal/mcp/testmcpserver;
    // the port runs its TS equivalent under node via a tiny wrapper script.
    buildMCPFixture();

    let cases = await loadCases(casesDir);
    if (process.env.NINE_EVAL_TIER) {
      cases = filterTier(cases, process.env.NINE_EVAL_TIER);
    }
    // NINE_EVAL_CASES narrows to specific case ids — the fast loop when
    // iterating on one case rather than running a whole tier.
    if (process.env.NINE_EVAL_CASES) {
      cases = filterIDs(cases, splitList(process.env.NINE_EVAL_CASES));
      if (cases.length === 0) {
        throw new Error(`NINE_EVAL_CASES=${JSON.stringify(process.env.NINE_EVAL_CASES)} matched no cases`);
      }
    }
    // NINE_EVAL_TAGS narrows to cases carrying any of the given tags.
    if (process.env.NINE_EVAL_TAGS) {
      cases = filterTags(cases, splitList(process.env.NINE_EVAL_TAGS));
      if (cases.length === 0) {
        throw new Error(`NINE_EVAL_TAGS=${JSON.stringify(process.env.NINE_EVAL_TAGS)} matched no cases`);
      }
    }
    // NINE_EVAL_RUNS overrides every case's repetitions.
    if (process.env.NINE_EVAL_RUNS) {
      const n = Number.parseInt(process.env.NINE_EVAL_RUNS, 10);
      if (!Number.isSafeInteger(n) || n <= 0) {
        throw new Error(`NINE_EVAL_RUNS=${JSON.stringify(process.env.NINE_EVAL_RUNS)}: want a positive integer`);
      }
      for (const c of cases) c.runs = n;
    }
    // NINE_EVAL_ARMS runs every case once per tool-exposition arm; unset runs
    // the default once.
    const arms = parseArms(process.env.NINE_EVAL_ARMS ?? "");

    const harness = new Harness();
    harness.nineBin = process.env.NINE_BINARY ?? "";
    harness.embedder = evalEmbedder();
    harness.contextBudget = evalContextBudget();
    const suite = new Suite({
      harness,
      models,
      arms,
      providerFor,
      judgeFn: newJudge(providerFor),
      replayRoot,
    });

    const report = await suite.run(undefined, cases);

    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
    const reportPath = path.join(reportsDir, `${stamp}.json`);
    await report.writeJSON(reportPath);
    console.log(`report: ${reportPath}\n\n${report.renderGrid()}`);

    if (report.fatal()) {
      throw new Error("eval suite failed: an at-or-above-class case missed its threshold, or a replay diverged");
    }
    },
  );
});

function splitList(s: string): string[] {
  return s.split(",").map((m) => m.trim()).filter((m) => m !== "");
}

function filterTier(cases: Case[], tier: string): Case[] {
  return cases.filter((c) => c.tier === tier);
}

// filterIDs keeps only the cases whose id appears in ids.
function filterIDs(cases: Case[], ids: string[]): Case[] {
  const want = new Set(ids);
  return cases.filter((c) => c.id !== undefined && want.has(c.id));
}

function filterTags(cases: Case[], tags: string[]): Case[] {
  const want = new Set(tags);
  return cases.filter((c) => (c.tags ?? []).some((t) => want.has(t)));
}

// buildMCPFixture writes an executable wrapper around the ported MCP server
// fixture (src/mcp/testmcpserver) and exports its path as NINE_EVAL_MCP_FIXTURE
// for cases that declare `setup.mcp_servers`.
function buildMCPFixture(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nine-eval-mcp-"));
  const fixture = path.join(dir, "testmcpserver");
  const main = path.join(here, "..", "..", "dist", "mcp", "testmcpserver", "main.js");
  if (!fs.existsSync(main)) {
    throw new Error(`MCP fixture not built: ${main} (run npm run build)`);
  }
  fs.writeFileSync(fixture, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(main)} "$@"\n`, {
    mode: 0o755,
  });
  process.env.NINE_EVAL_MCP_FIXTURE = fixture;
}
