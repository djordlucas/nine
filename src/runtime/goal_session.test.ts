import { describe, expect, it } from "vitest";

import type { BudgetConfig } from "../config/config.js";
import { ProcessLive, ProcessRunning, ProcessStopped, type Process } from "../memory/processes.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { InternalAgent } from "./agents.js";
import { newDaemon, type Daemon } from "./daemon.js";
import { PursueIdleIntervalMs } from "./goal_session.js";
import { PursueRole, ReflectionRole } from "./roles.js";
import { SelfReflectionAgentID, reconcileSelfReflection } from "./bootstrap.js";
import "./index.js";

// Port of internal/runtime/goal_session_test.go.

// goalDaemon is a daemon with a process store and no socket: goal sessions
// are written as processes, and these tests read the store.
async function goalDaemon(): Promise<[Daemon, Store]> {
  const store = await openTestStore();
  const a = new InternalAgent();
  a.build = () => null as never;
  const d = newDaemon("", a, null);
  d.configureProcesses(store, null);
  return [d, store];
}

describe("goal sessions", () => {
  it("require a process store", async () => {
    const a = new InternalAgent();
    a.build = () => null as never;
    const d = newDaemon("", a, null);
    await expect(d.spawnGoalSession(undefined, "goal-1", "")).rejects.toThrow();
  });

  // A goal session is the goal's pursue process: live, owning the session
  // whose id is the goal's, bound to the goal, waking every PursueIdleInterval.
  // Spawning twice keeps one process.
  it("writes its process once", async () => {
    const [d, store] = await goalDaemon();
    for (let i = 0; i < 2; i++) {
      const spawned = await d.spawnGoalSession(undefined, "goal-1", "");
      expect(spawned, `spawn #${i + 1}`).toBe(true);
    }
    const procs = store.processesOfSession("goal-1") ?? [];
    expect(procs.length).toBe(1);
    const p = procs[0]!;
    expect(p.tool).toBe("pursue");
    expect(p.mode).toBe(ProcessLive);
    expect(p.owner).toBe(true);
    expect(p.goal_id).toBe("goal-1");
    expect(p.role).toBe(PursueRole);
    expect(p.interval_secs).toBe(Math.floor(PursueIdleIntervalMs / 1000));
  });

  // A standing agent's process carries its work role, delegation opt-in and
  // trigger; a cron schedule replaces the interval.
  it("writes a standing session's role and trigger", async () => {
    const [d, store] = await goalDaemon();
    await d.spawnStandingSession(undefined, "sec-watch", "monitor", true, 0, "0 9 * * 1-5", {} as BudgetConfig);
    const [p, found] = store.processGet("goal:sec-watch");
    expect(found).toBe(true);
    expect(p.role).toBe("monitor");
    expect(p.delegates).toBe(true);
    expect(p.schedule).toBe("0 9 * * 1-5");
    expect(p.interval_secs ?? 0).toBe(0);
  });

  // Teardown removes a standing agent's processes, so nothing starts it again.
  it("teardown removes the standing session's processes", async () => {
    const [d, store] = await goalDaemon();
    await d.spawnStandingSession(undefined, "sec-watch", "monitor", false, 3_600_000, "", {} as BudgetConfig);
    await d.teardownStandingSession(undefined, "sec-watch");
    expect(store.processesOfSession("sec-watch") ?? []).toHaveLength(0);
    // Idempotent.
    await d.teardownStandingSession(undefined, "sec-watch");
  });

  // At the MaxGoalSessions cap a new goal gets no process; an existing one is
  // still spawnable.
  it("respects the max-running cap", async () => {
    const [d, store] = await goalDaemon();
    d.setMaxRunning(1);

    expect(await d.spawnGoalSession(undefined, "goal-1", "")).toBe(true);
    expect(await d.spawnGoalSession(undefined, "goal-2", "")).toBe(false);
    expect(await d.spawnGoalSession(undefined, "goal-1", "")).toBe(true);
    expect(store.processesRunning()).toBe(1);
  });

  // Reflection is per-session now (child agent, reflect_agent.go): reconcile
  // only migrates a legacy global process — it never creates one, and stops
  // one if a previous version left it running.
  it("reconciles self-reflection", async () => {
    const store = await openTestStore();
    // Nothing created when no legacy row exists.
    reconcileSelfReflection(store, 120_000);
    expect(store.processGet(SelfReflectionAgentID)[1]).toBe(false);

    // A legacy running row is stopped, not deleted (history stays readable).
    store.processUpsertDefinition({
      id: SelfReflectionAgentID,
      tool: "reflect",
      mode: ProcessLive,
      session_id: SelfReflectionAgentID,
      owner: true,
      role: ReflectionRole,
      interval_secs: 120,
      state: "",
    } as Process);
    store.processSetState(SelfReflectionAgentID, ProcessRunning);
    reconcileSelfReflection(store, 3_600_000);
    const [p, found] = store.processGet(SelfReflectionAgentID);
    expect(found).toBe(true);
    expect(p.state).toBe(ProcessStopped);
  });

  // A recurring goal's process wakes on its cadence: a duration is its
  // interval, a cron expression its schedule, and the goal reads the cadence
  // back. A bad cadence writes nothing.
  it("honours a cadence", async () => {
    const [d, store] = await goalDaemon();
    for (const c of [
      { goal: "daily", cadence: "24h", interval: 86400, schedule: "" },
      { goal: "mornings", cadence: "0 8 * * *", interval: 0, schedule: "0 8 * * *" },
    ]) {
      store.goalCreate(c.goal, "news", "", "operator");
      await d.spawnGoalSession(undefined, c.goal, c.cadence);
      const p = store.processGet("goal:" + c.goal)[0];
      expect(p.interval_secs ?? 0, c.goal).toBe(c.interval);
      expect(p.schedule ?? "", c.goal).toBe(c.schedule);
      const g = store.goalGet(c.goal)!;
      expect(g.schedule, c.goal).toBe(c.cadence);
    }

    await expect(d.spawnGoalSession(undefined, "bad", "daily")).rejects.toThrow();
    expect(store.processGet("goal:bad")[1]).toBe(false);

    // A wake cadence alone, as a [[process]] block gives one, does not make a
    // goal recurring.
    store.goalCreate("watch", "watch the repo", "", "config");
    await d.spawnStandingSession(undefined, "watch", "", false, 3_600_000, "", {} as BudgetConfig);
    expect(store.goalGet("watch")!.schedule ?? "").toBe("");
  });
});
