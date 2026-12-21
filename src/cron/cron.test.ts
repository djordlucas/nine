import { describe, expect, it } from "vitest";
import { parse, Schedule } from "./cron.js";

function mustParse(expr: string): Schedule {
  return parse(expr);
}

// Wall-clock fields, in the zone `next` computes in (the system local zone).
function parts(d: Date): [number, number, number, number, number, number, number] {
  return [
    d.getFullYear(),
    d.getMonth() + 1,
    d.getDate(),
    d.getHours(),
    d.getMinutes(),
    d.getSeconds(),
    d.getDay(),
  ];
}

describe("parse", () => {
  it.each([
    "",
    "* * * *", // 4 fields
    "* * * * * *", // 6 fields
    "60 * * * *", // minute out of range
    "* 24 * * *", // hour out of range
    "* * 0 * *", // dom below range
    "* * * 13 *", // month out of range
    "* * * * 8", // dow above range (7 aliases to 0, 8 invalid)
    "5-1 * * * *", // inverted range
    "*/0 * * * *", // zero step
    "a * * * *", // non-numeric
    "* * */x * *", // bad step
  ])("rejects %s", (expr) => {
    expect(() => parse(expr)).toThrow();
  });
});

describe("next", () => {
  it("weekdays at 09:00: from a Saturday, next is Monday 09:00", () => {
    const got = mustParse("0 9 * * 1-5").next(new Date(2026, 6, 4, 12, 0, 0));
    expect(parts(got)).toEqual([2026, 7, 6, 9, 0, 0, 1]);
  });

  it("every 15 minutes", () => {
    const got = mustParse("*/15 * * * *").next(new Date(2026, 6, 6, 9, 7, 0));
    expect(parts(got)).toEqual([2026, 7, 6, 9, 15, 0, 1]);
  });

  it("top of every hour: from 9:00 exactly, strictly-after means 10:00", () => {
    const got = mustParse("0 * * * *").next(new Date(2026, 6, 6, 9, 0, 0));
    expect(parts(got)).toEqual([2026, 7, 6, 10, 0, 0, 1]);
  });

  it("specific date/time: midnight on the 1st of the month", () => {
    const got = mustParse("0 0 1 * *").next(new Date(2026, 6, 6, 9, 0, 0));
    expect(parts(got)).toEqual([2026, 8, 1, 0, 0, 0, 6]);
  });

  it("never returns its input even when the input already matches", () => {
    const from = new Date(2026, 6, 6, 9, 0, 0, 30); // matches "0 9 * * *"
    const got = mustParse("0 9 * * *").next(from);
    expect(got.getTime()).toBeGreaterThan(from.getTime());
    expect([got.getHours(), got.getMinutes()]).toEqual([9, 0]);
  });

  it("day-of-month OR day-of-week (Vixie rule) when both are restricted", () => {
    // "on the 15th, OR on any Monday". From July 6 2026 (Mon), next matching
    // midnight is July 13 (the next Monday), which comes before the 15th.
    const got = mustParse("0 0 15 * 1").next(new Date(2026, 6, 6, 12, 0, 0));
    expect(parts(got)).toEqual([2026, 7, 13, 0, 0, 0, 1]);
  });

  it("dow=7 matches Sunday", () => {
    const got = mustParse("0 0 * * 7").next(new Date(2026, 6, 6, 0, 0, 0)); // Mon
    expect(got.getDay()).toBe(0);
  });
});
