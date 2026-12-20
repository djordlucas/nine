/**
 * Port of tests/evals/eval_test.go: the runnable entry point for the Nine eval
 * suite. Track R (replay) and case validation are infra-free and always run;
 * the live matrix (Track L) is opt-in via NINE_EVALS_LIVE=1 + NINE_EVAL_MODELS.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCases, replayDir, replayFixture, TrackReplay, TrackBoth } from "./runner/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const casesDir = path.join(here, "cases");
const replayRoot = path.join(here, "replay");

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
});
