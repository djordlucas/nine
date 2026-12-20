// Package cron parses standard 5-field cron expressions and computes the next
// firing time. It is intentionally small — just enough to schedule pre-defined
// agents (docs/predefined-agents.md, docs/scheduling.md) — and has no external
// dependencies.
//
// Fields, in order: minute (0-59), hour (0-23), day-of-month (1-31),
// month (1-12), day-of-week (0-6, Sunday=0; 7 is also accepted for Sunday).
// Each field supports "*", single values, ranges "a-b", lists "a,b,c", and
// steps "*/n" or "a-b/n". Month and day-of-week names are not supported.
//
// Day-of-month / day-of-week follow the common Vixie-cron rule: when both are
// restricted (neither is "*"), a day matches if EITHER field matches; when one
// is "*", the other is ANDed normally.

// Schedule is a parsed cron expression. The zero value is not usable; obtain one
// from parse.
export class Schedule {
  // Bit i set ⇒ value i matches. bigint stands in for Go's uint64 bitmasks
  // (JS bitwise ops stop at 32 bits, and minute needs bits 0-59).
  private readonly minute: bigint; // 0-59
  private readonly hour: bigint; // 0-23
  private readonly dom: bigint; // 1-31
  private readonly month: bigint; // 1-12
  private readonly dow: bigint; // 0-6 (Sunday=0)

  private readonly domRestricted: boolean; // day-of-month field was not "*"
  private readonly dowRestricted: boolean; // day-of-week field was not "*"

  constructor(
    minute: bigint,
    hour: bigint,
    dom: bigint,
    month: bigint,
    dow: bigint,
    domRestricted: boolean,
    dowRestricted: boolean,
  ) {
    this.minute = minute;
    this.hour = hour;
    this.dom = dom;
    this.month = month;
    this.dow = dow;
    this.domRestricted = domRestricted;
    this.dowRestricted = dowRestricted;
  }

  // next returns the earliest time strictly after `after` that matches the
  // schedule, computed in after's wall-clock zone and truncated to the minute.
  // (A JS Date carries no zone of its own; its wall-clock fields are read in
  // the system local zone, which is what Go's t.Location() is for times built
  // from time.Now()/time.Date in Local.) If no match is found within five years
  // it returns the zero time (year 1-01-01T00:00:00Z, Go's time.Time{}) — a
  // malformed schedule that can never fire, e.g. Feb 30.
  next(after: Date): Date {
    // Start from the top of the next minute. Go's Truncate floors the absolute
    // instant, which for whole minutes is the same as flooring the epoch ms.
    let t = new Date(Math.floor(after.getTime() / 60_000) * 60_000 + 60_000);
    // limit = t.AddDate(5, 0, 0): five calendar years out. setFullYear
    // normalizes exactly like Go's AddDate (Feb 29 + 5y ⇒ Mar 1).
    const limit = new Date(t.getTime());
    limit.setFullYear(limit.getFullYear() + 5);
    while (t.getTime() < limit.getTime()) {
      if (!bitSet(this.month, t.getMonth() + 1)) {
        // Jump to the first day of the next month.
        const first = new Date(t.getFullYear(), t.getMonth(), 1, 0, 0, 0, 0);
        t = addMonths(first, 1);
        continue;
      }
      if (!this.dayMatches(t)) {
        const midnight = new Date(t.getFullYear(), t.getMonth(), t.getDate(), 0, 0, 0, 0);
        t = addDays(midnight, 1);
        continue;
      }
      if (!bitSet(this.hour, t.getHours())) {
        const hourTop = new Date(t.getFullYear(), t.getMonth(), t.getDate(), t.getHours(), 0, 0, 0);
        t = new Date(hourTop.getTime() + 3_600_000);
        continue;
      }
      if (!bitSet(this.minute, t.getMinutes())) {
        t = new Date(t.getTime() + 60_000);
        continue;
      }
      return t;
    }
    return zeroTime();
  }

  // dayMatches applies the Vixie-cron day-of-month / day-of-week rule.
  private dayMatches(t: Date): boolean {
    const domOK = bitSet(this.dom, t.getDate());
    const dowOK = bitSet(this.dow, t.getDay()); // JS getDay: Sunday=0, same as Go
    if (this.domRestricted && this.dowRestricted) {
      return domOK || dowOK;
    }
    if (this.domRestricted) {
      return domOK;
    }
    if (this.dowRestricted) {
      return dowOK;
    }
    return true;
  }
}

// zeroTime is Go's time.Time{} (January 1, year 1, 00:00:00 UTC). The ISO
// parser maps the 4-digit year 0001 to year 1 (the 1900-offset quirk only
// applies to Date.UTC/setFullYear numeric args, not ISO strings).
function zeroTime(): Date {
  return new Date("0001-01-01T00:00:00.000Z");
}

// addMonths/addDays mirror Go's AddDate(0, n, 0) / AddDate(0, 0, n): calendar
// arithmetic on wall-clock fields with the same overflow normalization.
function addMonths(t: Date, months: number): Date {
  const d = new Date(t.getTime());
  d.setMonth(d.getMonth() + months);
  return d;
}

function addDays(t: Date, days: number): Date {
  const d = new Date(t.getTime());
  d.setDate(d.getDate() + days);
  return d;
}

interface FieldSpec {
  name: string;
  min: number;
  max: number;
}

const fields: FieldSpec[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day-of-week", min: 0, max: 6 },
];

// parse compiles a 5-field cron expression. It throws for the wrong field
// count or any field that is out of range or malformed.
export function parse(expr: string): Schedule {
  // Go: strings.Fields(strings.TrimSpace(expr)).
  const parts = expr
    .trim()
    .split(/\s+/)
    .filter((p) => p !== "");
  if (parts.length !== 5) {
    throw new Error(`cron: expected 5 fields, got ${parts.length} in ${JSON.stringify(expr)}`);
  }

  const masks: bigint[] = [];
  const restricted: boolean[] = [];
  for (let i = 0; i < fields.length; i++) {
    const spec = fields[i]!;
    let raw = parts[i]!;
    // day-of-week: accept 7 as an alias for Sunday(0) before parsing.
    if (i === 4) {
      raw = normalizeDOW(raw);
    }
    let mask: bigint;
    try {
      mask = parseField(raw, spec.min, spec.max);
    } catch (err) {
      throw new Error(`cron: ${spec.name} field: ${(err as Error).message}`);
    }
    masks.push(mask);
    restricted.push(raw !== "*");
  }

  return new Schedule(
    masks[0]!,
    masks[1]!,
    masks[2]!,
    masks[3]!,
    masks[4]!,
    restricted[2]!,
    restricted[4]!,
  );
}

// normalizeDOW rewrites the day-of-week token so a standalone 7 (or 7 inside a
// range/list/step) is treated as Sunday (0). Only exact "7" boundaries are
// rewritten to avoid corrupting multi-digit numbers (none valid here anyway).
function normalizeDOW(raw: string): string {
  const replaceToken = (tok: string): string => (tok === "7" ? "0" : tok);
  // Handle lists and ranges token by token.
  const out: string[] = [];
  for (const item of raw.split(",")) {
    if (item.includes("-")) {
      // Go: strings.SplitN(item, "-", 2) — only the first "-" splits.
      const dash = item.indexOf("-");
      const lo = item.slice(0, dash);
      // A step suffix may hang off the upper bound (a-b/n).
      let hi = item.slice(dash + 1);
      let step = "";
      const slash = hi.indexOf("/");
      if (slash >= 0) {
        step = hi.slice(slash);
        hi = hi.slice(0, slash);
      }
      out.push(replaceToken(lo) + "-" + replaceToken(hi) + step);
      continue;
    }
    out.push(replaceToken(item));
  }
  return out.join(",");
}

// parseField parses one cron field into a bitmask over [min,max].
function parseField(raw: string, min: number, max: number): bigint {
  let mask = 0n;
  for (const item of raw.split(",")) {
    if (item === "") {
      throw new Error(`empty term in ${JSON.stringify(raw)}`);
    }
    const [lo, hi, step] = parseTerm(item, min, max);
    for (let v = lo; v <= hi; v += step) {
      mask |= 1n << BigInt(v);
    }
  }
  return mask;
}

// parseTerm parses a single comma-free term: "*", "*/n", "a", "a-b", "a-b/n".
function parseTerm(item: string, min: number, max: number): [lo: number, hi: number, step: number] {
  let step = 1;
  const slash = item.indexOf("/");
  if (slash >= 0) {
    const stepStr = item.slice(slash + 1);
    item = item.slice(0, slash);
    const s = atoiStrict(stepStr);
    if (s === null || s <= 0) {
      throw new Error(`invalid step ${JSON.stringify(stepStr)}`);
    }
    step = s;
  }

  let lo: number;
  let hi: number;
  if (item === "*") {
    lo = min;
    hi = max;
  } else if (item.includes("-")) {
    // Go: strings.SplitN(item, "-", 2) — only the first "-" splits.
    const dash = item.indexOf("-");
    lo = atoiRange(item.slice(0, dash), min, max);
    hi = atoiRange(item.slice(dash + 1), min, max);
    if (lo > hi) {
      throw new Error(`range ${JSON.stringify(item)} is inverted`);
    }
  } else {
    lo = atoiRange(item, min, max);
    hi = lo;
  }
  return [lo, hi, step];
}

// atoiStrict is strconv.Atoi: optional sign, ASCII digits only (no whitespace),
// and it must fit in an int64 — otherwise null (Go's error).
function atoiStrict(s: string): number | null {
  if (!/^[+-]?\d+$/.test(s)) {
    return null;
  }
  const v = Number(s);
  if (!Number.isSafeInteger(v)) {
    return null;
  }
  return v;
}

function atoiRange(s: string, min: number, max: number): number {
  const v = atoiStrict(s);
  if (v === null) {
    throw new Error(`invalid value ${JSON.stringify(s)}`);
  }
  if (v < min || v > max) {
    throw new Error(`value ${v} out of range [${min},${max}]`);
  }
  return v;
}

function bitSet(mask: bigint, i: number): boolean {
  return (mask & (1n << BigInt(i))) !== 0n;
}
