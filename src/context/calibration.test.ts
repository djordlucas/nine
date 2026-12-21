import { describe, expect, it } from "vitest";
import { newBuilder } from "./builder.js";
import { newCalibration, observe, scale } from "./calibration.js";
import type { BuildInput, Config } from "./builder.js";
import * as llm from "../llm/index.js";

// The calibration moves a quarter of the way toward each reading, never below
// the estimate and never above 1.6; small calls are ignored.
describe("Calibration", () => {
  it("only scales up, capped, ignoring small calls", () => {
    const c = newCalibration();
    expect(scale(c)).toBe(1000);

    observe(c, 500, 900); // too small to read
    expect(scale(c)).toBe(1000);

    observe(c, 10_000, 12_000); // reads 1.2
    expect(scale(c)).toBe(1050);

    for (let i = 0; i < 50; i++) observe(c, 10_000, 30_000);
    expect(scale(c)).toBe(1600); // the cap

    for (let i = 0; i < 50; i++) observe(c, 10_000, 5_000);
    expect(scale(c)).toBe(1000); // never below

    // A null calibration reads as 1.0.
    observe(null, 10_000, 20_000);
    expect(scale(null)).toBe(1000);
  });

  it("keeps less history in the same budget, calibrated", () => {
    const history: llm.Message[] = [];
    for (let i = 0; i < 40; i++) {
      history.push({ Role: "user", Text: "word ".repeat(200), ToolCalls: null, ToolResults: null });
    }
    const plain = newBuilder({ budget: 8000 } satisfies Config);
    const calib = newCalibration();
    for (let i = 0; i < 30; i++) observe(calib, 10_000, 15_000);
    const scaled = newBuilder({ budget: 8000, calibration: calib } satisfies Config);

    const [reqPlain, usedPlain] = plain.buildWithUsage({ systemCore: "core", history } satisfies BuildInput);
    const [reqScaled, usedScaled] = scaled.buildWithUsage({ systemCore: "core", history } satisfies BuildInput);
    expect((reqScaled.messages ?? []).length).toBeLessThan((reqPlain.messages ?? []).length);
    expect(usedScaled).toBeLessThanOrEqual(8000);
    expect(usedPlain).toBeLessThanOrEqual(8000);
    expect(scaled.calibrated(1000)).toBe(scale(calib));
  });
});
