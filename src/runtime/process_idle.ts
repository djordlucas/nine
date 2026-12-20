import { log } from "../util/logger.js";
import { goalCadence } from "./goal_session.js";
import type { liveProc } from "./process_live.js";
import { durationString } from "./standing_observe.js";
import { StandingRunner } from "./standing_tools.js";
import { patchClass } from "../util/patch.js";

// Idle backoff (docs/goal-sessions.md): a goal session's clock wakes it to work
// on its goal, and once the work is done a wake finds nothing to do. Each such
// wake still pays for a full model call over the session's context, so a goal
// left active burns its budget re-reading itself. The runner counts the clock
// turns in a row that only looked, and from the second one waits twice as long
// before the next tick, up to IdleBackoffCap. A turn that acts, or a message or
// event the process is given, brings the cadence back.

// IdleBackoffAfter is how many clock turns in a row may change nothing before
// the clock slows down.
export const IdleBackoffAfter = 2;

// IdleBackoffCapMs is the longest an idle goal session waits between ticks,
// unless its own interval is longer (Go: 6 * time.Hour, in milliseconds).
export const IdleBackoffCapMs = 6 * 60 * 60 * 1000;
// IdleBackoffCap is the Go name kept for sibling callers.
export const IdleBackoffCap = IdleBackoffCapMs;

// lookTools only read: a turn that calls nothing else changed nothing. A tool
// missing from this list counts as acting, so a new tool can only make the
// backoff rarer, never hide work.
const lookTools: ReadonlySet<string> = new Set([
  "goal_get", "goal_list",
  "memory_get", "memory_list", "memory_query",
  "read_file", "list_files", "file_search_text", "diff_file", "trash_list",
  "skill_list", "skill_read", "skill_search",
  "doc_read", "doc_search",
  "tool_list", "tool_search", "tool_read",
  "time", "job_check", "job_list",
  "workflow_list", "workflow_get", "process_list", "process_show", "job_wait",
  "queued_messages_get", "queued_messages_count", "queued_messages_unconsumed_count",
]);

// turnActivity records whether a turn called a tool that is not lookTools.
export class turnActivity {
  acted = false;
  onTool(name: string): void {
    if (!lookTools.has(name)) {
      this.acted = true;
    }
  }
}

// idleBackoff is the wait before the next tick after streak idle clock turns
// in a row: the interval until the streak reaches IdleBackoffAfter, then
// doubling with each idle turn, up to the cap.
export function idleBackoff(intervalMs: number, streak: number): number {
  if (streak < IdleBackoffAfter) {
    return intervalMs;
  }
  const limit = Math.max(IdleBackoffCapMs, intervalMs);
  let d = intervalMs;
  for (let i = IdleBackoffAfter; i <= streak; i++) {
    d *= 2;
    if (d >= limit) {
      return limit;
    }
  }
  return d;
}

// backsOff reports whether a process's clock slows when it idles: a goal
// session on a fixed interval. A cron schedule or a recurring goal's cadence
// is one the operator set, and a process that is not bound to a goal may watch
// on purpose.
export function backsOff(lp: liveProc): boolean {
  return (lp.row.goal_id ?? "") !== "" && (lp.row.schedule ?? "") === "" && (lp.row.interval_secs ?? 0) > 0 &&
    goalCadence(lp.row.args ?? "") === "";
}

// noteTurn updates the idle streak after a turn the given trigger label
// caused, and when the clock should slow, moves the next tick back.
// (Declared async in standing_tools.ts's StandingRunner interface; the body is
// synchronous — the lock is the only await.)
patchClass(() => StandingRunner, "noteTurn", async function (this: StandingRunner, lp: liveProc, label: string, acted: boolean, now: Date): Promise<void> {
  if (!backsOff(lp)) {
    return;
  }
  const streak = await lp.mu.withLock(() => {
    if (acted || label !== "idle") {
      lp.idleStreak = 0;
    } else {
      lp.idleStreak++;
    }
    return lp.idleStreak;
  });
  if (streak < IdleBackoffAfter) {
    return;
  }
  const wait = idleBackoff((lp.row.interval_secs ?? 0) * 1000, streak); // Go: time.Duration(lp.row.IntervalSecs)*time.Second
  try {
    this.store.processSetNextAt(lp.row.id, new Date(now.getTime() + wait));
  } catch (err) {
    log.warn("live process: slow its idle clock", "id", lp.row.id, "err", err);
    return;
  }
  this.log.add(lp.row.id, "idle", `${streak} turns in a row changed nothing; next tick in ${durationString(wait)}`); // Go: wait.String()
});
