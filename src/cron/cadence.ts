import { parse } from "./cron.js";

// MinEvery is the shortest fixed interval a cadence may name: a process that
// wakes more often than this spends model calls faster than anything it could
// find would change. Value is in milliseconds (Go: time.Minute).
export const MinEvery = 60_000;

// minEveryLabel is how Go's fmt renders time.Minute ("1m0s") in error messages.
const minEveryLabel = "1m0s";

// MinEvery in nanoseconds, for comparing against parsed durations (which are
// computed in ns before being converted to ms).
const minEveryNs = MinEvery * 1e6;

// Cadence is a parsed cadence: exactly one of everyMs and schedule is set on
// success; an empty input yields both zero/empty (no cadence).
export interface Cadence {
  // Fixed interval in milliseconds (Go's time.Duration), 0 when schedule is set.
  everyMs: number;
  // 5-field cron expression, "" when everyMs is set.
  schedule: string;
}

// parseCadence reads how often something recurs, as a goal's schedule is
// given: a Go duration ("24h", "90m") is a fixed interval, anything else must
// be a 5-field cron expression ("0 8 * * *"). Exactly one of everyMs and
// schedule is set on success; an empty string is no cadence. Throws on input
// that is neither.
export function parseCadence(s: string): Cadence {
  s = s.trim();
  if (s === "") {
    return { everyMs: 0, schedule: "" };
  }
  const dNs = parseDurationNs(s);
  if (dNs !== null) {
    if (dNs < minEveryNs) {
      throw new Error(`cadence ${JSON.stringify(s)} is shorter than ${minEveryLabel}`);
    }
    return { everyMs: dNs / 1e6, schedule: "" };
  }
  try {
    parse(s);
  } catch (err) {
    throw new Error(
      `cadence ${JSON.stringify(s)} is neither a duration (24h, 90m) nor a 5-field cron expression: ${(err as Error).message}`,
    );
  }
  return { everyMs: 0, schedule: s };
}

// unitNs maps Go's time.ParseDuration unit names to nanoseconds. Both µ (U+00B5)
// and μ (U+03BC) are accepted for microseconds, as in Go.
const unitNs: Record<string, number> = {
  ns: 1,
  us: 1e3,
  "µs": 1e3,
  "μs": 1e3,
  ms: 1e6,
  s: 1e9,
  m: 60e9,
  h: 3600e9,
};

// maxInt64Ns is 1<<63 - 1, the largest Go time.Duration.
const maxInt64Ns = 9223372036854775807;

// parseDurationNs is a faithful port of Go's time.ParseDuration: it returns
// the duration in nanoseconds, or null where Go returns an error. Accepted
// forms: optional sign, then one or more "<number><unit>" segments where the
// number may have a fraction ("1.5h", "1h30m"); units are ns/us/µs/μs/ms/s/m/h.
// A lone "0" (with optional sign) is zero, as in Go.
function parseDurationNs(orig: string): number | null {
  let s = orig;
  let neg = false;
  if (s !== "") {
    const c = s[0]!;
    if (c === "-" || c === "+") {
      neg = c === "-";
      s = s.slice(1);
    }
  }
  // Special case: if all that is left is "0", this is zero.
  if (s === "0") {
    return 0;
  }
  if (s === "") {
    return null;
  }
  let d = 0;
  while (s !== "") {
    let v = 0; // integer part
    let f = 0; // fraction digits, value = v + f/scale
    let scale = 1;
    // The next character must be [0-9.]
    const c0 = s[0]!;
    if (!(c0 === "." || (c0 >= "0" && c0 <= "9"))) {
      return null;
    }
    // Consume [0-9]*
    const pl = s.length;
    while (s.length > 0 && s[0]! >= "0" && s[0]! <= "9") {
      const digit = s.charCodeAt(0) - 48;
      if (v > Math.floor((maxInt64Ns - digit) / 10)) {
        return null; // overflow
      }
      v = v * 10 + digit;
      s = s.slice(1);
    }
    const pre = pl !== s.length; // whether we consumed anything before a period
    // Consume (\.[0-9]*)?
    let post = false;
    if (s !== "" && s[0] === ".") {
      s = s.slice(1);
      const pl2 = s.length;
      while (s.length > 0 && s[0]! >= "0" && s[0]! <= "9") {
        const digit = s.charCodeAt(0) - 48;
        if (f <= Math.floor((maxInt64Ns - digit) / 10)) {
          f = f * 10 + digit;
          scale *= 10;
        }
        s = s.slice(1);
      }
      post = pl2 !== s.length;
    }
    if (!pre && !post) {
      return null; // no digits (e.g. ".s" or "-.s")
    }
    // Consume unit: everything up to the next digit or '.'.
    let i = 0;
    while (i < s.length && s[i] !== "." && !(s[i]! >= "0" && s[i]! <= "9")) {
      i++;
    }
    if (i === 0) {
      return null; // missing unit
    }
    const u = s.slice(0, i);
    s = s.slice(i);
    const unit = unitNs[u];
    if (unit === undefined) {
      return null; // unknown unit
    }
    if (v > Math.floor(maxInt64Ns / unit)) {
      return null; // overflow
    }
    v *= unit;
    if (f > 0) {
      // float64 math, as in Go: truncation toward zero for positive values.
      v += Math.trunc(f * (unit / scale));
      if (v > maxInt64Ns) {
        return null; // overflow
      }
    }
    d += v;
    if (d > maxInt64Ns) {
      return null; // overflow
    }
  }
  return neg ? -d : d;
}
