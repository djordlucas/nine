import { describe, expect, it } from "vitest";
import { parseCadence } from "./cadence.js";

describe("parseCadence", () => {
  it.each([
    { in: "", everyMs: 0, schedule: "" },
    { in: "24h", everyMs: 24 * 3_600_000, schedule: "" },
    { in: " 90m ", everyMs: 90 * 60_000, schedule: "" },
    { in: "0 8 * * *", everyMs: 0, schedule: "0 8 * * *" },
  ])("accepts %s", (c) => {
    expect(parseCadence(c.in)).toEqual({ everyMs: c.everyMs, schedule: c.schedule });
  });

  it.each(["30s", "daily", "0 25 * * *"])("rejects %s", (s) => {
    expect(() => parseCadence(s)).toThrow();
  });
});
