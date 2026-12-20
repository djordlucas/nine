import { RepeatStopPrefix } from "../agent/repeats.js";
import type { SessionEvent } from "../memory/events.js";
import { EvGoalCreated, EvGoalStatus } from "../memory/journal_state.js";
import { log } from "../util/logger.js";
import { evProcessPaused } from "./process_budget.js";
import type { liveProc } from "./process_live.js";
import { clipDetail, evStandingFailing, evStandingStopped } from "./standing_observe.js";
import { StandingRunner } from "./standing_tools.js";
import { patchClass } from "../util/patch.js";

// Reflection's digest (docs/self-model.md): a reflect process's tick used to
// ask the session to "reflect on your recent sessions" while giving it nothing
// about them, so its notes said only that a cycle ran — 48 times a day, idle
// or not. The runner now reads the journal since the last reflection and hands
// the process a digest: what ran, what failed, what was paused or stopped. A
// tick with nothing new to read is skipped and costs nothing.

// digestPageSize and digestMaxEvents bound one digest's journal read.
export const digestPageSize = 2000;
export const digestMaxEvents = 50_000;

// digestLineCap bounds how many items each digest list names.
export const digestLineCap = 5;

declare module "./standing_tools.js" {
  interface StandingRunner {
    // activityDigest reads the journal after seq, leaving out the reflecting
    // session's own events, and returns a digest of it and the last seq read.
    // The digest is empty when no other session ran a turn and no process or
    // goal changed.
    activityDigest(self: string, after: number): [digest: string, last: number, err: Error | null];
    // sessionLabel names a session for the digest: a goal's description when
    // the session pursues one, otherwise its id.
    sessionLabel(id: string): string;
  }
}

patchClass(() => StandingRunner, "activityDigest", function (this: StandingRunner, self: string, after: number): [string, number, Error | null] {
  let last = after;
  const turns = new Map<string, number>();
  const tokens = new Map<string, number>();
  const errs = new Map<string, number>();
  const toolFails = new Map<string, number>();
  const repeats: string[] = [];
  const changes: string[] = [];
  let read = 0;
  while (read < digestMaxEvents) {
    let evs: SessionEvent[] | null;
    try {
      evs = this.store.sessionEventsAfter(last, digestPageSize);
    } catch (err) {
      return ["", after, err as Error];
    }
    if (evs === null) {
      evs = [];
    }
    for (const e of evs) {
      last = e.seq ?? last;
      if (e.agent_id === self) {
        continue;
      }
      // Go: json.Unmarshal(e.Payload, &p) with the error ignored — a payload
      // that is not an object reads as empty.
      const p = payloadObject(e.payload);
      switch (e.type) {
        case "turn_end": {
          turns.set(e.agent_id, (turns.get(e.agent_id) ?? 0) + 1);
          const msg = typeof p["error"] === "string" ? (p["error"] as string) : "";
          if (msg !== "") {
            const key = clipDetail(msg, 120);
            errs.set(key, (errs.get(key) ?? 0) + 1);
          }
          const res = typeof p["result"] === "string" ? (p["result"] as string) : "";
          if (res.startsWith(RepeatStopPrefix)) {
            repeats.push(clipDetail(res, 160));
          }
          break;
        }
        case "llm_response":
          tokens.set(e.agent_id, (tokens.get(e.agent_id) ?? 0) + num(p["input_tokens"]) + num(p["output_tokens"]));
          break;
        case "tool_end": {
          const msg = typeof p["err"] === "string" ? (p["err"] as string) : "";
          if (msg !== "") {
            const name = typeof p["name"] === "string" ? (p["name"] as string) : "";
            toolFails.set(name, (toolFails.get(name) ?? 0) + 1);
          }
          break;
        }
        case evProcessPaused:
        case evStandingFailing:
        case evStandingStopped:
        case EvGoalStatus:
        case EvGoalCreated:
          // Go: clipDetail(string(e.Payload), 160) — the raw JSON text.
          changes.push(`${e.type} ${e.agent_id} ${clipDetail(payloadString(e.payload), 160)}`);
          break;
      }
    }
    read += evs.length;
    if (evs.length < digestPageSize) {
      break;
    }
  }
  if (turns.size === 0 && changes.length === 0) {
    return ["", last, null];
  }

  let b = "Sessions that ran turns, with the tokens their model calls used:\n";
  for (const id of byCount(turns)) {
    b += `- ${this.sessionLabel(id)}: ${turns.get(id) ?? 0} turns, ${tokens.get(id) ?? 0} tokens\n`;
  }
  if (errs.size > 0) {
    b += "Turns that failed:\n";
    for (const msg of capped(byCount(errs))) {
      b += `- ${errs.get(msg) ?? 0}x ${msg}\n`;
    }
  }
  if (toolFails.size > 0) {
    b += "Tool calls that failed:\n";
    for (const name of capped(byCount(toolFails))) {
      b += `- ${name}: ${toolFails.get(name) ?? 0}\n`;
    }
  }
  if (repeats.length > 0) {
    b += "Turns stopped for repeating a call:\n";
    for (const s of capped(repeats)) {
      b += `- ${s}\n`;
    }
  }
  if (changes.length > 0) {
    b += "Processes and goals that changed:\n";
    for (const s of capped(changes)) {
      b += `- ${s}\n`;
    }
    const n = changes.length - digestLineCap;
    if (n > 0) {
      b += `- and ${n} more\n`;
    }
  }
  return [b, last, null];
});

// reflectionDigest is the digest a reflect process's tick carries, and false
// when there is nothing new to reflect on. The first tick after a start reads
// from the end of the session's own last turn. A journal the runner cannot
// read is reflected on without a digest, as before.
patchClass(() => StandingRunner, "reflectionDigest", async function (this: StandingRunner, lp: liveProc): Promise<[string, boolean]> {
  const session = lp.row.session_id ?? "";
  let after = await lp.mu.withLock(() => lp.reflectedSeq);
  if (after === 0) {
    let seq: number;
    try {
      seq = this.store.lastEventSeq(session);
    } catch (err) {
      log.warn("reflection: find its last turn", "session", session, "err", err);
      return ["", true];
    }
    after = seq;
  }
  const [digest, last, err] = this.activityDigest(session, after);
  if (err !== null) {
    log.warn("reflection: read the journal", "session", session, "err", err);
    return ["", true];
  }
  await lp.mu.withLock(() => {
    lp.reflectedSeq = last;
  });
  if (digest === "") {
    this.log.add(lp.row.id, "skipped", "nothing new since the last reflection");
    return ["", false];
  }
  return [digest, true];
});

patchClass(() => StandingRunner, "sessionLabel", function (this: StandingRunner, id: string): string {
  try {
    const g = this.store.goalGet(id);
    if (g !== null) {
      // Go: fmt.Sprintf("goal %q (%s)", clipDetail(g.Description, 80), id)
      return `goal ${JSON.stringify(clipDetail(g.description, 80))} (${id})`;
    }
  } catch {
    // Go: err == nil && g != nil — a read failure falls back to the id.
  }
  return id;
});

// payloadObject reads an event payload as the object map the Go code unmarshals
// into: a non-object payload reads as empty.
function payloadObject(payload: unknown): Record<string, unknown> {
  if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
    return payload as Record<string, unknown>;
  }
  if (typeof payload === "string") {
    try {
      const v: unknown = JSON.parse(payload);
      if (typeof v === "object" && v !== null && !Array.isArray(v)) {
        return v as Record<string, unknown>;
      }
    } catch {
      // reads as empty
    }
  }
  return {};
}

// payloadString is Go's string(e.Payload): the raw JSON text of the payload.
function payloadString(payload: unknown): string {
  if (typeof payload === "string") {
    return payload;
  }
  if (payload === undefined || payload === null) {
    return "";
  }
  return JSON.stringify(payload);
}

// byCount returns m's keys, the largest count first (ties by key, ascending).
function byCount(m: Map<string, number>): string[] {
  const keys = [...m.keys()];
  keys.sort((a, b) => {
    const d = (m.get(b) ?? 0) - (m.get(a) ?? 0);
    if (d !== 0) {
      return d;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return keys;
}

function capped(s: string[]): string[] {
  return s.length > digestLineCap ? s.slice(0, digestLineCap) : s;
}

function num(v: unknown): number {
  return typeof v === "number" ? Math.trunc(v) : 0; // Go: f, _ := v.(float64); int(f)
}
