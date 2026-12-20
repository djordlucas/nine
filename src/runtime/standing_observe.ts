import { log } from "../util/logger.js";
import type { Store } from "../memory/db.js";
import type { SessionEvent } from "../memory/events.js";
import type { Process } from "../memory/processes.js";

// standingLogSize is how many recent calls per standing tool the ring buffer
// keeps. Enough to see a pattern in `nine tool logs`, small enough that a
// hundred standing tools cost nothing worth measuring.
const standingLogSize = 50;

// StandingLogEntry is one line of recent activity. Wire type: property names are
// the json tag names; `at` is a Date that JSON-marshals to an RFC3339 string,
// as Go's time.Time does.
export interface StandingLogEntry {
  at: Date;
  outcome: string; // continued | completed | failed
  detail?: string;
}

// standingLog is a bounded per-tool ring of recent calls.
//
// It is deliberately in memory and deliberately lossy. A standing tool on a
// ten-second cadence makes 8,640 calls a day; the point of this buffer is to
// answer "what has it been doing lately" without any of that reaching the
// journal or the database (see journalTransition for the rule).
//
// add/recent are synchronous (the Go methods take a sync.Mutex; JS is
// single-threaded, so a plain map is race-free and the sibling call sites use
// the results synchronously).
export class standingLog {
  entries: Map<string, StandingLogEntry[]> = new Map();

  add(id: string, outcome: string, detail: string): void {
    let e = this.entries.get(id) ?? [];
    e = [...e, { at: new Date(), outcome, detail }];
    if (e.length > standingLogSize) {
      e = e.slice(e.length - standingLogSize);
    }
    this.entries.set(id, e);
  }

  // recent returns up to n entries, newest last. n <= 0 returns all of them.
  recent(id: string, n: number): StandingLogEntry[] {
    let e = this.entries.get(id) ?? [];
    if (n > 0 && e.length > n) {
      e = e.slice(e.length - n);
    }
    return [...e];
  }
}

export function newStandingLog(): standingLog {
  return new standingLog();
}

// Standing-tool journal event types. These are the *only* things a standing run
// writes to the journal.
export const evStandingStarted = "standing_started";
export const evStandingStopped = "standing_stopped";
export const evStandingFailing = "standing_failing";
export const evStandingRecovered = "standing_recovered";
export const evStandingReported = "standing_reported";

// journalTransition records a standing tool's state change or its output.
//
// **A standing run's ordinary calls are not journal events, and that is a rule
// rather than an omission.** A tool on a ten-second cadence is 8,640 calls a
// day; writing each one would swamp session_events, distort the retention scrub,
// and bury what `nine trace` exists to show. What is journaled is *things
// happening*: started, stopped, entering and leaving `failing`, and any cycle
// that produced output. Volume is then proportional to events, not to time.
//
// The counterpart rule is that anything a standing tool does which *reaches the
// world* is audited as usual — every net.http call still lands in the journal
// under R-TVM.12, unamended. A standing tool's own heartbeat is not an event;
// what it does is.
//
// Events are attributed to the standing tool's id as the agent, so
// `nine trace <id>` reads a standing tool's history the way it reads a session's.
// Turn is always 0: a standing run has cycles, not turns, and pretending
// otherwise would give the replay machinery something it cannot replay.
export function journalTransition(store: Store | null, id: string, evType: string, payload: unknown): void {
  if (store === null) {
    return;
  }
  let raw: string;
  try {
    raw = JSON.stringify(payload);
  } catch {
    raw = "{}";
  }
  const ev: SessionEvent = {
    agent_id: id,
    turn: 0,
    span_id: "standing",
    type: evType,
    payload: raw, // stored as raw JSON text, like Go's json.RawMessage
  };
  try {
    store.sessionEventsAppend([ev]);
  } catch (err) {
    log.warn("standing tool: journal", "id", id, "type", evType, "err", err);
  }
}

// triggerText renders a standing tool's cadence for display.
export function triggerText(t: Process): string {
  if (t.schedule) {
    return "cron " + t.schedule;
  }
  if (t.interval_secs && t.interval_secs > 0) {
    return "every " + durationString(t.interval_secs * 1000);
  }
  return "—";
}

// durationString renders milliseconds the way Go's time.Duration.String does:
// 24h → "24h0m0s", 90s → "1m30s", 1.5s → "1.5s", 500ms → "500ms".
export function durationString(ms: number): string {
  const neg = ms < 0;
  let u = Math.abs(Math.trunc(ms));
  if (u === 0) return "0s";
  const sign = neg ? "-" : "";
  const hours = Math.floor(u / 3_600_000);
  u %= 3_600_000;
  const mins = Math.floor(u / 60_000);
  u %= 60_000;
  const secs = Math.floor(u / 1000);
  const frac = u % 1000;
  const secPart = (s: number, f: number): string => {
    if (f === 0) return `${s}s`;
    const fracStr = (f / 1000).toFixed(3).replace(/0+$/, "");
    return `${s}${fracStr}s`;
  };
  if (hours > 0) return `${sign}${hours}h${mins}m` + secPart(secs, frac);
  if (mins > 0) return `${sign}${mins}m` + secPart(secs, frac);
  if (secs > 0) return sign + secPart(secs, frac);
  return `${sign}${frac}ms`;
}

// clipDetail truncates s to n bytes plus an ellipsis, exactly as the Go
// s[:n]+"…" does (byte-based; a multi-byte rune at the boundary is cut, as in Go).
export function clipDetail(s: string, n: number): string {
  if (s.length <= n) {
    return s;
  }
  return s.slice(0, n) + "…";
}
