import { describe, expect, it } from "vitest";

import { ProcessLive, type Process } from "../memory/processes.js";
import { liveProc } from "./process_live.js";
import { IdleBackoffAfter, IdleBackoffCap, backsOff, idleBackoff, turnActivity } from "./process_idle.js";
import { eventually, liveSetup, runCleanups, tickUntil } from "./live_harness.test.js";

// Port of internal/runtime/process_idle_test.go.

const min = 60_000;

// The wait stays at the interval until the streak reaches IdleBackoffAfter,
// then doubles with each idle turn up to the cap; an interval above the cap is
// kept.
describe("idleBackoff", () => {
  it("doubles up to the cap", () => {
    const five = 5 * min;
    const cases: Array<{ interval: number; streak: number; want: number }> = [
      { interval: five, streak: 0, want: five },
      { interval: five, streak: 1, want: five },
      { interval: five, streak: 2, want: 10 * min },
      { interval: five, streak: 3, want: 20 * min },
      { interval: five, streak: 4, want: 40 * min },
      { interval: five, streak: 7, want: 5 * 60 * min + 20 * min },
      { interval: five, streak: 8, want: IdleBackoffCap },
      { interval: five, streak: 40, want: IdleBackoffCap },
      { interval: 12 * 60 * min, streak: 5, want: 12 * 60 * min },
    ];
    for (const c of cases) {
      expect(idleBackoff(c.interval, c.streak), `streak ${c.streak}`).toBe(c.want);
    }
    expect(IdleBackoffAfter).toBe(2);
  });

  // Only a tool outside lookTools counts as acting; an unknown tool acts.
  it("counts only tools that change something", () => {
    const looked = new turnActivity();
    for (const name of ["goal_get", "read_file", "memory_get", "time"]) {
      looked.onTool(name);
    }
    expect(looked.acted).toBe(false);
    for (const name of ["write_file", "web_search", "goal_update_status", "a_tool_added_later"]) {
      const a = new turnActivity();
      a.onTool(name);
      expect(a.acted, name).toBe(true);
    }
  });

  // A goal session whose clock turns only look waits longer before each next
  // tick from the second one on, and says so in its log; a turn that acts
  // brings the interval back.
  it("slows a goal session's clock and acting resets it", async () => {
    const [r, store, sessions] = await liveSetup({
      id: "goal:g1",
      state: "",
      session_id: "g1",
      goal_id: "g1",
      interval_secs: 1,
      report_to: "nobody",
    } as Process);
    store.goalCreate("g1", "keep up with the news", "", "operator");
    sessions.tools = ["goal_get"];

    await tickUntil(r, "two idle turns", () => sessions.seen().length >= 2);
    await eventually("the idle note in the log", () => {
      for (const e of r.log.recent("goal:g1", 0)) {
        if (e.outcome === "idle" && (e.detail ?? "").includes("next tick in 2s")) {
          return true;
        }
      }
      return false;
    });
    const p = store.processGet("goal:g1")[0];
    const next = new Date(p.next_at ?? "").getTime();
    if (Number.isNaN(next)) {
      throw new Error(`next tick ${JSON.stringify(p.next_at)} does not parse`);
    }
    expect(next - Date.now()).toBeGreaterThanOrEqual(1000);

    sessions.tools = ["goal_get", "web_search"];
    const n = sessions.seen().length;
    await tickUntil(r, "a turn that acts", () => sessions.seen().length > n);
    await eventually("the streak cleared", async () =>
      r.liveMu.withLock(async () => {
        const lp = r.lives.get("goal:g1");
        if (lp === undefined) return false;
        return lp.mu.withLock(() => lp.idleStreak === 0);
      }),
    );
    await runCleanups();
  }, 30_000);

  // A process that is not bound to a goal keeps its cadence however idle it
  // is.
  it("does not back off an unbound process", () => {
    const lp = new liveProc({ id: "watch", tool: "", state: "", mode: ProcessLive, owner: true, interval_secs: 60 } as Process);
    expect(backsOff(lp)).toBe(false);
    lp.row.goal_id = "g1";
    lp.row.schedule = "0 9 * * *";
    expect(backsOff(lp)).toBe(false);
    lp.row.schedule = "";
    lp.row.args = JSON.stringify({ schedule: "24h" });
    expect(backsOff(lp)).toBe(false);
  });

  // A goal session's clock turn starts fresh; an unbound process keeps its
  // session's history.
  it("starts a goal clock turn fresh", async () => {
    for (const c of [
      { row: { id: "goal:g1", state: "", session_id: "g1", goal_id: "g1", interval_secs: 1, report_to: "nobody" } as Process, want: true },
      { row: { id: "digest", state: "", session_id: "digest-session", interval_secs: 1, report_to: "nobody" } as Process, want: false },
    ]) {
      const [r, store, sessions] = await liveSetup({ ...c.row });
      if (c.row.goal_id !== undefined) {
        store.goalCreate(c.row.goal_id!, "news", "", "operator");
      }
      await tickUntil(r, "a clock turn", () => sessions.seen().length >= 1);
      expect(sessions.fresh[0], c.row.id).toBe(c.want);
      await runCleanups();
    }
  }, 30_000);
});
